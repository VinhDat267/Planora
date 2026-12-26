export interface NativeOAuthHosts {
  authorizeHost: string;
  tokenHost: string;
  apiHost: string;
}

export interface NativeOAuthHostConfirmProps {
  serviceLabel: string;
  hosts: NativeOAuthHosts;
  onConfirm: () => void;
  onCancel: () => void;
  confirmClassName: string;
  cancelClassName: string;
}

export function NativeOAuthHostConfirm({
  serviceLabel,
  hosts,
  onConfirm,
  onCancel,
  confirmClassName,
  cancelClassName,
}: NativeOAuthHostConfirmProps) {
  return (
    <div
      role="region"
      aria-label={`Xác nhận máy chủ ${serviceLabel}`}
      className="mt-3 p-3 rounded-lg border border-[#E8E0D6] dark:border-[#4a4038] bg-[#F8F4EE] dark:bg-[#2A2420]/50 text-xs v3-space-y-2"
    >
      <p className="font-semibold text-[#1a0e08] dark:text-[#F3EEE8]">
        Xác nhận chuyển hướng tới máy chủ OAuth đáng tin cậy:
      </p>
      <ul className="list-disc pl-4 v3-space-y-0.5 text-[#51463E] dark:text-[#D7CEC4]">
        <li>Authorize: <code>{hosts.authorizeHost}</code></li>
        <li>Token: <code>{hosts.tokenHost}</code></li>
        <li>API: <code>{hosts.apiHost}</code></li>
      </ul>
      <div className="flex items-center gap-2 pt-1">
        <button type="button" className={confirmClassName} onClick={onConfirm}>
          {`Tiếp tục tới ${serviceLabel}`}
        </button>
        <button type="button" className={cancelClassName} onClick={onCancel}>
          Huỷ
        </button>
      </div>
    </div>
  );
}
