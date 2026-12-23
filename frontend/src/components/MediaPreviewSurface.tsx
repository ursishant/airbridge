import React, { useState, useEffect } from 'react';
import { Download, Loader2 } from 'lucide-react';
import { AsyncStateNotice } from './AsyncStateNotice';
import { LiveStatusRegion } from './LiveStatusRegion';
import { ScrollableRegion } from './ScrollableRegion';
import { appendRetryNonce, preflightPreviewUrl } from '../utils/previewPreflight';
import type { PreviewKind } from '../utils/filePreview';
import { useTranslation } from '../i18n';

export interface MediaPreviewSurfaceProps {
  kind: PreviewKind;
  fileName: string;
  mediaUrl: string;
  zoomed: boolean;
  onToggleZoom: () => void;
  onDownload: () => void;
  codeLoading?: boolean;
  codeError?: string | null;
  codeContent?: string | null;
  onRetryCode?: () => void;
}

type SurfaceStatus = 'loading' | 'ready' | 'error';

export const MediaPreviewSurface: React.FC<MediaPreviewSurfaceProps> = ({
  kind,
  fileName,
  mediaUrl,
  zoomed,
  onToggleZoom,
  onDownload,
  codeLoading = false,
  codeError = null,
  codeContent = null,
  onRetryCode,
}) => {
  const { t } = useTranslation();
  const [retryNonce, setRetryNonce] = useState(0);
  const [mediaStatus, setMediaStatus] = useState<SurfaceStatus>(() =>
    kind === 'code' || kind === 'unknown' ? 'ready' : 'loading'
  );
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [pdfPreflightPassed, setPdfPreflightPassed] = useState(false);

  const effectiveMediaUrl = appendRetryNonce(mediaUrl, retryNonce);

  // Authenticated HEAD / bounded preflight check for PDFs before mounting <iframe>
  useEffect(() => {
    if (kind !== 'pdf' || !effectiveMediaUrl) return;

    let cancelled = false;
    const controller = new AbortController();

    preflightPreviewUrl(effectiveMediaUrl, { signal: controller.signal })
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setPdfPreflightPassed(true);
          setMediaError(null);
        } else {
          setPdfPreflightPassed(false);
          setMediaStatus('error');
          setMediaError(result.error || t('filePreview.loadError'));
        }
      })
      .catch((err) => {
        if (cancelled || (err instanceof Error && err.name === 'AbortError')) return;
        setPdfPreflightPassed(false);
        setMediaStatus('error');
        setMediaError(err instanceof Error && err.message ? err.message : t('filePreview.loadError'));
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [effectiveMediaUrl, kind, t]);

  const handleRetryMedia = () => {
    setMediaError(null);
    setMediaStatus('loading');
    if (kind === 'pdf') {
      setPdfPreflightPassed(false);
    }
    setRetryNonce((prev) => prev + 1);
  };

  const downloadAction = {
    label: t('filePreview.download'),
    onClick: onDownload,
    icon: <Download className="w-3.5 h-3.5" />,
    testId: 'preview-error-download-btn',
  };

  if (kind === 'code') {
    return (
      <ScrollableRegion
        role="region"
        aria-label={t('filePreview.regionAriaLabel', { name: fileName })}
        className="w-full h-[76vh] overflow-auto rounded-3xl p-4 sm:p-6 font-mono text-xs text-slate-200 leading-relaxed text-left"
      >
        <LiveStatusRegion
          politeness="polite"
          active={codeLoading}
          data-testid="preview-loading-overlay"
          className="h-full flex items-center justify-center gap-2 text-slate-300"
        >
          {codeLoading && (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              <span>{t('filePreview.loadingMedia')}</span>
            </>
          )}
        </LiveStatusRegion>
        {!codeLoading && (codeError ? (
          <div className="h-full flex items-center justify-center">
            <AsyncStateNotice
              variant="error"
              tone="dark"
              title={t('filePreview.loadError')}
              description={t('filePreview.mediaUnavailableHint')}
              detail={codeError}
              onRetry={onRetryCode}
              secondaryAction={downloadAction}
              className="w-full max-w-md"
              testId="preview-error-fallback"
            />
          </div>
        ) : (
          <pre className="whitespace-pre-wrap break-words">{codeContent}</pre>
        ))}
      </ScrollableRegion>
    );
  }

  const showLoadingOverlay = mediaStatus === 'loading';

  return (
    <div className="relative w-full h-full flex items-center justify-center">
      <LiveStatusRegion
        politeness="polite"
        active={showLoadingOverlay}
        data-testid="preview-loading-overlay"
        className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2.5 bg-[#0B0E14]/80 backdrop-blur-sm text-slate-200"
      >
        {showLoadingOverlay && (
          <>
            <Loader2 className="w-6 h-6 animate-spin text-[#60A5FA]" aria-hidden="true" />
            <span className="text-xs font-medium">{t('filePreview.loadingMedia')}</span>
          </>
        )}
      </LiveStatusRegion>

      {mediaStatus === 'error' ? (
        <div className="w-full h-full min-h-[280px] p-6 flex items-center justify-center">
          <AsyncStateNotice
            variant="error"
            tone="dark"
            title={t('filePreview.loadError')}
            description={t('filePreview.mediaUnavailableHint')}
            detail={mediaError}
            onRetry={handleRetryMedia}
            secondaryAction={downloadAction}
            className="w-full max-w-md"
            testId="preview-error-fallback"
          />
        </div>
      ) : (
        <>

      {kind === 'image' && (
        <div className={`w-full h-full flex items-center justify-center ${zoomed ? 'overflow-auto' : ''}`}>
          <button
            type="button"
            onClick={onToggleZoom}
            aria-pressed={zoomed}
            aria-label={zoomed ? `${t('filePreview.zoomOut')} ${fileName}` : `${t('filePreview.zoomIn')} ${fileName}`}
            className={`flex items-center justify-center bg-transparent border-0 p-0 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-inset ${
              zoomed ? 'cursor-zoom-out' : 'w-full h-full cursor-zoom-in'
            }`}
          >
            <img
              key={`image:${retryNonce}`}
              src={effectiveMediaUrl}
              alt={fileName}
              onLoad={() => {
                setMediaStatus('ready');
                setMediaError(null);
              }}
              onError={() => {
                setMediaStatus('error');
                setMediaError(t('filePreview.loadError'));
              }}
              className={`transition-transform duration-300 ${
                zoomed ? 'scale-150 max-w-none' : 'max-w-full max-h-[76vh] object-contain'
              }`}
            />
          </button>
        </div>
      )}

      {kind === 'video' && (
        <video
          key={`video:${retryNonce}`}
          src={effectiveMediaUrl}
          controls
          autoPlay
          playsInline
          onLoadedData={() => {
            setMediaStatus('ready');
            setMediaError(null);
          }}
          onCanPlay={() => {
            setMediaStatus('ready');
            setMediaError(null);
          }}
          onError={() => {
            setMediaStatus('error');
            setMediaError(t('filePreview.loadError'));
          }}
          className="ab-focus-inset w-full h-full max-h-[76vh] rounded-3xl bg-black"
        />
      )}

      {kind === 'audio' && (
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
            <h4 className="font-display text-base font-bold text-white truncate">{fileName}</h4>
            <p className="font-mono text-xs text-slate-400 mt-1">Streaming directly over local Wi-Fi</p>
          </div>
          <audio
            key={`audio:${retryNonce}`}
            src={effectiveMediaUrl}
            controls
            autoPlay
            onLoadedData={() => {
              setMediaStatus('ready');
              setMediaError(null);
            }}
            onCanPlay={() => {
              setMediaStatus('ready');
              setMediaError(null);
            }}
            onError={() => {
              setMediaStatus('error');
              setMediaError(t('filePreview.loadError'));
            }}
            className="w-full"
          />
        </div>
      )}

      {kind === 'pdf' && pdfPreflightPassed && (
        <iframe
          key={`pdf:${retryNonce}`}
          src={effectiveMediaUrl}
          title={fileName}
          onLoad={() => {
            setMediaStatus('ready');
            setMediaError(null);
          }}
          onError={() => {
            setMediaStatus('error');
            setMediaError(t('filePreview.loadError'));
          }}
          className="w-full h-[76vh] bg-white border-0"
        />
      )}
        </>
      )}
    </div>
  );
};
