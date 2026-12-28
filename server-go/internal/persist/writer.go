package persist

import (
	"sync"
	"time"
)

const (
	// DefaultDebounce is the coalescing window before flushing dirty state to disk.
	DefaultDebounce = 75 * time.Millisecond
	// DefaultMaxWait bounds how long a continuous burst of mutations can delay a flush.
	DefaultMaxWait = 500 * time.Millisecond
)

// WriterOptions configures a coalesced single-flight Writer.
type WriterOptions struct {
	Debounce time.Duration
	MaxWait  time.Duration
	OnError  func(error)
	saveFn   func(dataDir string, snap Snapshot) error
}

type flushWaiter struct {
	targetGen uint64
	ch        chan error
}

// Writer coalesces rapid state mutations into single-flight atomic state.json writes
// on a dedicated background worker goroutine.
type Writer struct {
	dataDir  string
	build    func() Snapshot
	debounce time.Duration
	maxWait  time.Duration
	onError  func(error)
	saveFn   func(dataDir string, snap Snapshot) error

	mu          sync.Mutex
	dirty       bool
	closed      bool
	gen         uint64
	flushedGen  uint64
	flushReqGen uint64
	waiters     []flushWaiter

	wakeCh chan struct{}
	doneCh chan struct{}
}

// NewWriter creates a coalesced background state writer. If dataDir is empty or build is nil,
// the returned Writer is a safe no-op that spawns no background goroutine.
func NewWriter(dataDir string, build func() Snapshot, opts ...WriterOptions) *Writer {
	debounce := DefaultDebounce
	maxWait := DefaultMaxWait
	var onError func(error)
	saveFn := Save
	if len(opts) > 0 {
		o := opts[0]
		if o.Debounce > 0 {
			debounce = o.Debounce
		}
		if o.MaxWait > 0 {
			maxWait = o.MaxWait
		}
		onError = o.OnError
		if o.saveFn != nil {
			saveFn = o.saveFn
		}
	}
	if maxWait > 0 && maxWait < debounce {
		maxWait = debounce
	}

	w := &Writer{
		dataDir:  dataDir,
		build:    build,
		debounce: debounce,
		maxWait:  maxWait,
		onError:  onError,
		saveFn:   saveFn,
		wakeCh:   make(chan struct{}, 1),
		doneCh:   make(chan struct{}),
	}
	if dataDir == "" || build == nil {
		close(w.doneCh)
		return w
	}
	go w.run()
	return w
}

// Schedule marks persisted state dirty and wakes the background writer without blocking.
func (w *Writer) Schedule() {
	if w == nil || w.dataDir == "" || w.build == nil {
		return
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		return
	}
	w.dirty = true
	w.gen++
	w.mu.Unlock()
	w.wake()
}

// Flush immediately persists any pending dirty state and waits for any in-flight write
// covering the current mutation generation to finish.
func (w *Writer) Flush() error {
	if w == nil || w.dataDir == "" || w.build == nil {
		return nil
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		<-w.doneCh
		return nil
	}
	if !w.dirty && w.flushedGen >= w.gen {
		w.mu.Unlock()
		return nil
	}
	target := w.gen
	if target > w.flushReqGen {
		w.flushReqGen = target
	}
	ch := make(chan error, 1)
	w.waiters = append(w.waiters, flushWaiter{targetGen: target, ch: ch})
	w.mu.Unlock()

	w.wake()
	return <-ch
}

// Close stops accepting new schedules, synchronously flushes any pending dirty or in-flight
// state, and waits for the background worker goroutine to exit. Close is idempotent.
func (w *Writer) Close() error {
	if w == nil || w.dataDir == "" || w.build == nil {
		return nil
	}
	w.mu.Lock()
	if w.closed {
		w.mu.Unlock()
		<-w.doneCh
		return nil
	}
	w.closed = true
	var ch chan error
	if w.dirty || w.flushedGen < w.gen {
		target := w.gen
		if target > w.flushReqGen {
			w.flushReqGen = target
		}
		ch = make(chan error, 1)
		w.waiters = append(w.waiters, flushWaiter{targetGen: target, ch: ch})
	}
	w.mu.Unlock()

	w.wake()
	var err error
	if ch != nil {
		err = <-ch
	}
	<-w.doneCh
	return err
}

func (w *Writer) wake() {
	select {
	case w.wakeCh <- struct{}{}:
	default:
	}
}

func (w *Writer) run() {
	defer close(w.doneCh)

	var debounceTimer *time.Timer
	var debounceC <-chan time.Time
	var maxWaitTimer *time.Timer
	var maxWaitC <-chan time.Time

	stopTimers := func() {
		if debounceTimer != nil {
			if !debounceTimer.Stop() {
				select {
				case <-debounceTimer.C:
				default:
				}
			}
			debounceTimer = nil
			debounceC = nil
		}
		if maxWaitTimer != nil {
			if !maxWaitTimer.Stop() {
				select {
				case <-maxWaitTimer.C:
				default:
				}
			}
			maxWaitTimer = nil
			maxWaitC = nil
		}
	}
	defer stopTimers()

	var lastSeenGen uint64

	for {
		w.mu.Lock()
		dirty := w.dirty
		closed := w.closed
		gen := w.gen
		needImmediate := w.flushReqGen > w.flushedGen
		w.mu.Unlock()

		if dirty && (needImmediate || closed || w.debounce <= 0) {
			stopTimers()
			lastSeenGen = gen
			w.doWrite()
			continue
		}

		if !dirty && closed {
			w.mu.Lock()
			w.notifyAllWaitersLocked(nil)
			w.mu.Unlock()
			return
		}

		if dirty {
			if gen != lastSeenGen {
				lastSeenGen = gen
				if debounceTimer == nil {
					debounceTimer = time.NewTimer(w.debounce)
					debounceC = debounceTimer.C
				} else {
					if !debounceTimer.Stop() {
						select {
						case <-debounceTimer.C:
						default:
						}
					}
					debounceTimer.Reset(w.debounce)
				}
				if maxWaitTimer == nil && w.maxWait > 0 {
					maxWaitTimer = time.NewTimer(w.maxWait)
					maxWaitC = maxWaitTimer.C
				}
			}
		} else {
			stopTimers()
		}

		select {
		case <-w.wakeCh:
		case <-debounceC:
			stopTimers()
			w.doWrite()
		case <-maxWaitC:
			stopTimers()
			w.doWrite()
		}
	}
}

func (w *Writer) doWrite() {
	w.mu.Lock()
	if !w.dirty {
		w.mu.Unlock()
		return
	}
	targetGen := w.gen
	w.dirty = false
	w.mu.Unlock()

	snap := w.build()
	err := w.saveFn(w.dataDir, snap)
	if err != nil && w.onError != nil {
		w.onError(err)
	}

	w.mu.Lock()
	if targetGen > w.flushedGen {
		w.flushedGen = targetGen
	}
	w.notifyWaitersLocked(err)
	w.mu.Unlock()
}

func (w *Writer) notifyWaitersLocked(err error) {
	if len(w.waiters) == 0 {
		return
	}
	remaining := w.waiters[:0]
	for _, waiter := range w.waiters {
		if waiter.targetGen <= w.flushedGen {
			waiter.ch <- err
		} else {
			remaining = append(remaining, waiter)
		}
	}
	w.waiters = remaining
}

func (w *Writer) notifyAllWaitersLocked(err error) {
	for _, waiter := range w.waiters {
		waiter.ch <- err
	}
	w.waiters = nil
}
