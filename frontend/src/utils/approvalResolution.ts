export type ApprovalResolution = 'denied' | 'expired' | null;

export interface ApprovalResolutionPayload {
  approved?: boolean;
  status?: string;
  denied?: boolean;
  expired?: boolean;
}

export interface ApprovalServerInfoSlice {
  pendingApprovalRequests?: Array<{ id: string }>;
  approvedDevices?: string[];
  officeSecurity?: {
    isPendingApproval?: boolean;
  };
}

export function parseApprovalResolution(
  data: ApprovalResolutionPayload | null | undefined
): Exclude<ApprovalResolution, null> {
  if (data && (data.expired === true || data.status === 'expired')) {
    return 'expired';
  }
  return 'denied';
}

export function applyDeviceApprovalResolved<T extends ApprovalServerInfoSlice>(
  prev: T | null,
  deviceId: string,
  approved: boolean,
  isMyDevice: boolean
): T | null {
  if (!prev) return null;
  const pendingApprovalRequests = (prev.pendingApprovalRequests || []).filter(
    (r) => r.id !== deviceId
  );
  const approvedDevices = approved
    ? [...(prev.approvedDevices || []).filter((id) => id !== deviceId), deviceId]
    : (prev.approvedDevices || []).filter((id) => id !== deviceId);

  return {
    ...prev,
    pendingApprovalRequests,
    approvedDevices,
    ...(isMyDevice && prev.officeSecurity
      ? {
          officeSecurity: {
            ...prev.officeSecurity,
            isPendingApproval: false,
          },
        }
      : {}),
  };
}
