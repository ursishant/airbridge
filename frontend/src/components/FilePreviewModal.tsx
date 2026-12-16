import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  X,
  Download,
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  Copy,
  Check,
  Music,
  Film,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Loader2,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import type { UploadedFileItem } from '../hooks/useWebSocket';
import { getAuthHeaders } from '../utils/device';
import { copyToClipboard } from '../utils/clipboard';
import { buildRawMediaUrl } from '../utils/mediaUrl';

export interface PreviewableFileItem extends UploadedFileItem {
  isDirectory?: boolean;
  fileCount?: number;
}

interface FilePreviewModalProps {
  file: PreviewableFileItem | null;
  files: PreviewableFileItem[];
  onSelectFile: (file: PreviewableFileItem) => void;
  onDownload: (file: PreviewableFileItem) => void;
  onClose: () => void;
  showToast: (msg: string) => void;
}

const IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'm4v', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'wav', 'flac', 'aac', 'ogg']);
const CODE_EXTS = new Set([
  'txt', 'md', 'json', 'js', 'ts', 'tsx', 'jsx', 'py', 'css', 'scss',
  'yml', 'yaml', 'csv', 'log', 'sh', 'sql', 'env', 'ini', 'toml', 'rs', 'go', 'java', 'cpp', 'c', 'h',
]);
const PDF_EXTS = new Set(['pdf']);

export function isPreviewableFile(name: string, isDirectory?: boolean): boolean {
  if (isDirectory) return false;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return (
    IMAGE_EXTS.has(ext) ||
    VIDEO_EXTS.has(ext) ||
    AUDIO_EXTS.has(ext) ||
    CODE_EXTS.has(ext) ||
    PDF_EXTS.has(ext)
  );
}

function getPreviewKind(name: string): 'image' | 'video' | 'audio' | 'code' | 'pdf' | 'unknown' {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'unknown';
}

type MediaLoadStatus = 'loading' | 'loaded' | 'error';

interface MediaStateWrapperProps {
  status: MediaLoadStatus;
  errorMessage: string;
  loadingLabel?: string;
  onRetry: () => void;
  children: React.ReactNode;
}

const MediaStateWrapper: React.FC<MediaStateWrapperProps> = ({
  status,
  errorMessage,
  loadingLabel = 'Loading preview...',
  onRetry,
  children,
}) => {
  if (status === 'error') {
    return (
      <div
        role="alert"
        className="w-full h-full min-h-[260px] flex flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <div className="w-11 h-11 rounded-2xl bg-rose-500/15 border border-rose-500/25 flex items-center justify-center text-rose-400">
          <AlertCircle className="w-5 h-5" />
        </div>
        <div className="space-y-1 max-w-sm">
          <p className="font-display text-sm font-semibold text-white">Preview unavailable</p>
          <p className="text-xs text-slate-400">{errorMessage}</p>
        </div>
        <button
          type="button"
          onClick={onRetry}
          className="apple-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-white transition-colors"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Retry</span>
        </button>
      </div>
    );
  }

  return (
    <div className="relative w-full h-full flex items-center justify-center">
      {children}
      {status === 'loading' && (
        <div className="absolute inset-0 z-10 flex items-center justify-center gap-2 bg-[#0B0E14]/80 text-slate-300 text-xs pointer-events-none">
          <Loader2 className="w-4 h-4 animate-spin text-[#60A5FA]" />
          <span>{loadingLabel}</span>
        </div>
      )}
    </div>
  );
};

export const FilePreviewModal: React.FC<FilePreviewModalProps> = ({
  file,
  files,
  onSelectFile,
  onDownload,
  onClose,
  showToast,
}) => {
  const [zoomed, setZoomed] = useState(false);
  const [textContent, setTextContent] = useState<string | null>(null);
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState<string | null>(null);
  const [copiedText, setCopiedText] = useState(false);
  const [mediaStatus, setMediaStatus] = useState<MediaLoadStatus>('loading');
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [pdfReady, setPdfReady] = useState(false);

  const previewableList = files.filter((f) => isPreviewableFile(f.name, f.isDirectory));
  const currentIdx = file ? previewableList.findIndex((f) => f.name === file.name) : -1;
  const prevFile = currentIdx > 0 ? previewableList[currentIdx - 1] : null;
  const nextFile = currentIdx >= 0 && currentIdx < previewableList.length - 1 ? previewableList[currentIdx + 1] : null;

  const kind = file ? getPreviewKind(file.name) : 'unknown';
  const filePath = file?.path ?? '';
  const mediaUrl = filePath ? buildRawMediaUrl(filePath, retryNonce) : '';

  const handleRetry = () => {
    setMediaStatus('loading');
    setMediaError(null);
    setPdfReady(false);
    setTextError(null);
    setRetryNonce((n) => n + 1);
  };

  useEffect(() => {
    setZoomed(false);
    setCopiedText(false);
    setRetryNonce(0);
    setMediaStatus('loading');
    setMediaError(null);
    setPdfReady(false);
  }, [file?.name, kind]);

  useEffect(() => {
    setTextContent(null);
    setTextError(null);

    if (!filePath || kind !== 'code') return;

    let cancelled = false;
    setTextLoading(true);
    fetch(buildRawMediaUrl(filePath, retryNonce), { headers: getAuthHeaders() })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (!cancelled) {
          setTextContent(text.length > 250000 ? text.slice(0, 250000) + '\n\n... [Preview truncated at 250 KB]' : text);
        }
      })
      .catch((err) => {
        if (!cancelled) setTextError(err?.message || 'Unable to load preview');
      })
      .finally(() => {
        if (!cancelled) setTextLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [filePath, kind, retryNonce]);

  useEffect(() => {
    if (!filePath || kind !== 'pdf' || !mediaUrl) return;
    let cancelled = false;
    setMediaStatus('loading');
    setMediaError(null);
    setPdfReady(false);

    fetch(mediaUrl, { method: 'HEAD', headers: getAuthHeaders() })
      .then((res) => {
        if (cancelled) return;
        if (!res.ok) {
          setMediaStatus('error');
          setMediaError(`Unable to load PDF preview (HTTP ${res.status})`);
          return;
        }
        setPdfReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setMediaStatus('error');
          setMediaError('Unable to load PDF preview');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [filePath, kind, mediaUrl]);

  useEffect(() => {
    if (!file) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowLeft' && prevFile) {
        onSelectFile(prevFile);
      } else if (e.key === 'ArrowRight' && nextFile) {
        onSelectFile(nextFile);
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [file, prevFile, nextFile, onSelectFile, onClose]);

  const formatBytes = (bytes: number) => {
    if (!bytes) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  };

  const handleCopySnippet = async () => {
    if (!textContent) return;
    const ok = await copyToClipboard(textContent);
    if (ok) {
      setCopiedText(true);
      showToast('Copied file contents to clipboard');
      setTimeout(() => setCopiedText(false), 2000);
    }
  };

  return (
    <AnimatePresence>
      {file && (
        <motion.div
          key="quicklook-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onClose}
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-2xl flex flex-col items-center justify-center p-3 sm:p-6"
        >
          {/* Top HUD Bar */}
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-5xl flex items-center justify-between gap-3 px-4 py-3 mb-3 rounded-2xl bg-[#121621]/90 border border-white/10 text-white shadow-2xl"
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-9 h-9 rounded-xl bg-white/10 flex items-center justify-center shrink-0 text-[#60A5FA]">
                {kind === 'image' && <ImageIcon className="w-4 h-4" />}
                {kind === 'video' && <Film className="w-4 h-4" />}
                {kind === 'audio' && <Music className="w-4 h-4" />}
                {kind === 'code' && <FileCode2 className="w-4 h-4" />}
                {(kind === 'pdf' || kind === 'unknown') && <FileText className="w-4 h-4" />}
              </div>
              <div className="min-w-0">
                <p className="font-display text-xs sm:text-sm font-bold truncate text-white">
                  {file.name}
                </p>
                <p className="font-mono text-[10px] text-slate-400">
                  {formatBytes(file.size)}
                  {previewableList.length > 1 && ` • ${currentIdx + 1} of ${previewableList.length}`}
                  {' • Use ← → arrows'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {kind === 'image' && (
                <button
                  onClick={() => setZoomed((z) => !z)}
                  className="apple-press p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors"
                  title={zoomed ? 'Fit to screen' : 'Zoom in'}
                >
                  {zoomed ? <ZoomOut className="w-4 h-4" /> : <ZoomIn className="w-4 h-4" />}
                </button>
              )}

              {kind === 'code' && textContent && (
                <button
                  onClick={handleCopySnippet}
                  className="apple-press flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-white transition-colors"
                >
                  {copiedText ? <Check className="w-3.5 h-3.5 text-[#10B981]" /> : <Copy className="w-3.5 h-3.5" />}
                  <span className="hidden sm:inline">{copiedText ? 'Copied' : 'Copy'}</span>
                </button>
              )}

              <button
                onClick={() => onDownload(file)}
                className="apple-press flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-[#F8FAFC] hover:bg-[#E2E8F0] text-[#0B0D11] text-xs font-semibold transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download</span>
              </button>

              <button
                onClick={onClose}
                className="apple-press p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition-colors"
                aria-label="Close preview"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </motion.div>

          {/* Main Stage + Prev/Next Chevrons */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-5xl flex-1 min-h-0 flex items-center justify-center"
          >
            {prevFile && (
              <button
                onClick={() => onSelectFile(prevFile)}
                className="apple-press hidden sm:flex absolute left-2 z-20 p-3 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 backdrop-blur-md transition-colors"
                title={`Previous: ${prevFile.name}`}
              >
                <ChevronLeft className="w-5 h-5" />
              </button>
            )}

            <motion.div
              key={file.name}
              initial={{ opacity: 0, scale: 0.97 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              className="w-full h-full max-h-[78vh] rounded-3xl overflow-hidden bg-[#0B0E14] border border-white/10 shadow-2xl flex items-center justify-center"
            >
              {kind === 'image' && (
                <MediaStateWrapper
                  status={mediaStatus}
                  errorMessage={mediaError || 'Unable to load image preview'}
                  loadingLabel="Loading image..."
                  onRetry={handleRetry}
                >
                  <div className={`w-full h-full flex items-center justify-center ${zoomed ? 'overflow-auto cursor-zoom-out' : 'cursor-zoom-in'}`}>
                    <img
                      key={`${file.name}-${retryNonce}`}
                      src={mediaUrl}
                      alt={file.name}
                      onClick={() => setZoomed((z) => !z)}
                      onLoad={() => setMediaStatus('loaded')}
                      onError={() => {
                        setMediaStatus('error');
                        setMediaError('Unable to load image preview');
                      }}
                      className={`transition-all duration-300 ${
                        mediaStatus === 'loaded' ? 'opacity-100' : 'opacity-0'
                      } ${
                        zoomed ? 'scale-150 max-w-none' : 'max-w-full max-h-[76vh] object-contain'
                      }`}
                    />
                  </div>
                </MediaStateWrapper>
              )}

              {kind === 'video' && (
                <MediaStateWrapper
                  status={mediaStatus}
                  errorMessage={mediaError || 'Unable to load video preview'}
                  loadingLabel="Loading video..."
                  onRetry={handleRetry}
                >
                  <video
                    key={`${file.name}-${retryNonce}`}
                    src={mediaUrl}
                    controls
                    autoPlay
                    playsInline
                    onLoadedMetadata={() => setMediaStatus('loaded')}
                    onLoadedData={() => setMediaStatus('loaded')}
                    onCanPlay={() => setMediaStatus('loaded')}
                    onError={() => {
                      setMediaStatus('error');
                      setMediaError('Unable to load video preview');
                    }}
                    className="w-full h-full max-h-[76vh] bg-black outline-none"
                  />
                </MediaStateWrapper>
              )}

              {kind === 'audio' && (
                <MediaStateWrapper
                  status={mediaStatus}
                  errorMessage={mediaError || 'Unable to load audio preview'}
                  loadingLabel="Loading audio..."
                  onRetry={handleRetry}
                >
                  <div className="w-full max-w-md p-8 text-center space-y-6">
                    <div className="mx-auto w-24 h-24 rounded-2xl bg-[#1E293B] border border-white/10 flex items-center justify-center">
                      <div className="flex items-end gap-1.5 h-10">
                        <span className="w-1.5 h-8 bg-[#60A5FA] rounded-full animate-eq-bar" style={{ animationDelay: '0ms' }} />
                        <span className="w-1.5 h-10 bg-[#60A5FA] rounded-full animate-eq-bar" style={{ animationDelay: '180ms' }} />
                        <span className="w-1.5 h-6 bg-[#60A5FA] rounded-full animate-eq-bar" style={{ animationDelay: '340ms' }} />
                        <span className="w-1.5 h-9 bg-[#60A5FA] rounded-full animate-eq-bar" style={{ animationDelay: '120ms' }} />
                      </div>
                    </div>
                    <div>
                      <h4 className="font-display text-base font-bold text-white truncate">{file.name}</h4>
                      <p className="font-mono text-xs text-slate-400 mt-1">Streaming directly over local Wi-Fi</p>
                    </div>
                    <audio
                      key={`${file.name}-${retryNonce}`}
                      src={mediaUrl}
                      controls
                      autoPlay
                      onLoadedMetadata={() => setMediaStatus('loaded')}
                      onLoadedData={() => setMediaStatus('loaded')}
                      onCanPlay={() => setMediaStatus('loaded')}
                      onError={() => {
                        setMediaStatus('error');
                        setMediaError('Unable to load audio preview');
                      }}
                      className="w-full"
                    />
                  </div>
                </MediaStateWrapper>
              )}

              {kind === 'pdf' && (
                <MediaStateWrapper
                  status={mediaStatus}
                  errorMessage={mediaError || 'Unable to load PDF preview'}
                  loadingLabel="Loading PDF..."
                  onRetry={handleRetry}
                >
                  {pdfReady && (
                    <iframe
                      key={`${file.name}-${retryNonce}`}
                      src={mediaUrl}
                      title={file.name}
                      onLoad={() => setMediaStatus('loaded')}
                      onError={() => {
                        setMediaStatus('error');
                        setMediaError('Unable to load PDF preview');
                      }}
                      className="w-full h-[76vh] bg-white border-0"
                    />
                  )}
                </MediaStateWrapper>
              )}

              {kind === 'code' && (
                <div className="w-full h-[76vh] overflow-auto p-4 sm:p-6 font-mono text-xs text-slate-200 leading-relaxed text-left">
                  {textLoading ? (
                    <div className="h-full flex items-center justify-center gap-2 text-slate-400">
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Loading file preview...</span>
                    </div>
                  ) : textError ? (
                    <div
                      role="alert"
                      className="h-full flex flex-col items-center justify-center gap-3 text-center font-sans"
                    >
                      <div className="w-11 h-11 rounded-2xl bg-rose-500/15 border border-rose-500/25 flex items-center justify-center text-rose-400">
                        <AlertCircle className="w-5 h-5" />
                      </div>
                      <div className="space-y-1">
                        <p className="font-display text-sm font-semibold text-white">Preview unavailable</p>
                        <p className="text-xs text-rose-400">{textError}</p>
                      </div>
                      <button
                        type="button"
                        onClick={handleRetry}
                        className="apple-press inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-semibold text-white transition-colors"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Retry</span>
                      </button>
                    </div>
                  ) : (
                    <pre className="whitespace-pre-wrap break-words">{textContent}</pre>
                  )}
                </div>
              )}
            </motion.div>

            {nextFile && (
              <button
                onClick={() => onSelectFile(nextFile)}
                className="apple-press hidden sm:flex absolute right-2 z-20 p-3 rounded-full bg-black/60 hover:bg-black/80 text-white border border-white/15 backdrop-blur-md transition-colors"
                title={`Next: ${nextFile.name}`}
              >
                <ChevronRight className="w-5 h-5" />
              </button>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
