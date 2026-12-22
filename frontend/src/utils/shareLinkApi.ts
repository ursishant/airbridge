import { getAuthHeaders } from './device.ts';
import { serverUrl } from './serverUrl.ts';
import type {
  ShareLinkRecord,
  ShareRequestDecisionResult,
} from './shareApprovalQueue.ts';

export type ShareRequestDecision = 'accept' | 'decline';

export interface ShareLinkRevokeResult {
  ok: boolean;
  error?: string;
}

export function getShareRequestDecisionSuccessMessage(
  decision: ShareRequestDecision
): string {
  return decision === 'accept' ? 'Guest request accepted' : 'Guest request declined';
}

export async function revokeShareLinkApi(id: string): Promise<ShareLinkRevokeResult> {
  try {
    const res = await fetch(serverUrl(`/api/share-links/${encodeURIComponent(id)}`), {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errData.error || 'Could not revoke share link' };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Could not revoke share link',
    };
  }
}

export async function decideShareRequestApi(
  linkId: string,
  requestId: string,
  decision: ShareRequestDecision
): Promise<ShareRequestDecisionResult> {
  try {
    const res = await fetch(
      serverUrl(
        `/api/share-links/${encodeURIComponent(linkId)}/requests/${encodeURIComponent(requestId)}/decision`
      ),
      {
        method: 'POST',
        headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ decision }),
      }
    );
    if (!res.ok) {
      const errData = (await res.json().catch(() => ({}))) as { error?: string };
      return { ok: false, error: errData.error || 'Could not process guest request' };
    }
    const data = (await res.json().catch(() => ({}))) as { link?: ShareLinkRecord };
    return data.link ? { ok: true, link: data.link } : { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Could not process guest request',
    };
  }
}

export async function decideShareRequestWithToast(
  decide: (
    linkId: string,
    requestId: string,
    decision: ShareRequestDecision
  ) => Promise<ShareRequestDecisionResult>,
  linkId: string,
  requestId: string,
  decision: ShareRequestDecision,
  showToast?: (msg: string, type?: 'error') => void
): Promise<ShareRequestDecisionResult> {
  const result = await decide(linkId, requestId, decision);
  if (result.ok) {
    showToast?.(getShareRequestDecisionSuccessMessage(decision));
  } else {
    showToast?.(result.error || 'Could not process guest request', 'error');
  }
  return result;
}
