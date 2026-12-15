import { useEffect, useId, useRef, useState, type ComponentType, type FormEvent } from 'react';
import type { PluginUiManifest } from '@wap/tool-schemas';
import { apiClient } from '../../services/api-client';
import { userErrorMessage } from '../../services/user-error';
import type { ServiceInfo } from '../../types';
import { ScopeCandidatePicker } from './ScopeCandidatePicker';
import {
  PRIMARY_CONNECT_BTN,
  SECONDARY_ACTION_BTN,
  DANGER_GHOST_BTN,
  connectionBadgeClass,
  type ConnectionBadgeTone,
} from './ServiceConnectionCard';

export interface PluginDraft {
  credentials: Record<string, string>;
  scopes: string[];
  newScope: string;
}

export interface PluginFeedback {
  kind: 'saved' | 'success' | 'rejected' | 'timeout' | null;
  message: string;
  time: string;
}

export interface PluginConnectionProps {
  service: ServiceInfo;
  manifest?: PluginUiManifest;
  canEdit?: boolean;
  draft?: PluginDraft;
  busy?: 'save' | 'test' | 'disconnect';
  error?: string;
  result?: PluginFeedback;
  onKeyInputChanged?: (key: string, value: string) => void;
  onScopeInputChanged?: (value: string) => void;
  onAddScope?: () => void;
  onRemoveScope?: (index: number) => void;
  onToggleScopeValue?: (value: string) => void;
  onSave?: () => void | Promise<void>;
  onTest?: () => void | Promise<void>;
  onDisconnect?: () => void | Promise<void>;
  refresh?: () => Promise<void>;
}

export type CustomSettingsComponent = ComponentType<PluginConnectionProps>;

/**
 * Strict static allowlist for custom plugin settings components.
 * Unknown or prototype keys always fall back to the generic manifest UI.
 */
export const CUSTOM_SETTINGS_COMPONENTS: Readonly<Record<string, CustomSettingsComponent>> = Object.freeze({});

export function resolveCustomSettingsComponent(key?: string): CustomSettingsComponent | null {
  if (typeof key !== 'string' || key.length === 0) {
    return null;
  }
  if (!Object.hasOwn(CUSTOM_SETTINGS_COMPONENTS, key)) {
    return null;
  }
  return CUSTOM_SETTINGS_COMPONENTS[key] ?? null;
}

function badgeForService(service: ServiceInfo): { text: string; tone: ConnectionBadgeTone } {
  if (service.personalStatus === 'reconnect_required') {
    return { text: 'Cần kết nối lại', tone: 'error' };
  }
  if (service.personalStatus === 'scope_required' || service.personalStatus === 'needs_scope') {
    return { text: 'Cần chọn phạm vi', tone: 'warning' };
  }
  if (!service.configured && !service.connected) {
    return { text: 'Chưa kết nối', tone: 'neutral' };
  }
  if (service.connectionStatus === 'healthy' || service.connected) {
    return { text: 'Kết nối tốt', tone: 'connected' };
  }
  if (service.connectionStatus === 'unhealthy') {
    return { text: 'Không kết nối được', tone: 'error' };
  }
  return { text: 'Chưa kiểm tra', tone: 'warning' };
}

function connectModeLabel(connectMode: string): string {
  switch (connectMode) {
    case 'oauth2':
      return 'OAuth 2.0';
    case 'pairing':
      return 'Ghép nối 1 chạm';
    case 'external_connector':
      return 'Kết nối mở rộng';
    case 'shared_credentials':
      return 'Khoá truy cập';
    default:
      return connectMode;
  }
}

export function PluginConnection(props: PluginConnectionProps) {
  const manifest = props.manifest ?? props.service.ui;
  const customKey = manifest?.customSettingsComponentKey;
  const CustomComponent = resolveCustomSettingsComponent(customKey);
  if (CustomComponent) {
    return <CustomComponent {...props} manifest={manifest} />;
  }
  return <GenericManifestPluginConnection {...props} manifest={manifest} />;
}

function GenericManifestPluginConnection({
  service,
  manifest,
  canEdit = true,
  draft,
  busy,
  error,
  result,
  onKeyInputChanged,
  onScopeInputChanged,
  onAddScope,
  onRemoveScope,
  onToggleScopeValue,
  onSave,
  onTest,
  onDisconnect,
  refresh,
}: PluginConnectionProps) {
  const uid = useId();
  const [localDraft, setLocalDraft] = useState<PluginDraft>(() => ({
    credentials: {},
    scopes: service.allowedScope ?? [],
    newScope: '',
  }));
  const [localBusy, setLocalBusy] = useState<'save' | 'test' | 'disconnect' | undefined>(undefined);
  const [localError, setLocalError] = useState<string>('');
  const [localResult, setLocalResult] = useState<PluginFeedback | undefined>(undefined);
  const abortControllersRef = useRef(new Set<AbortController>());

  useEffect(() => {
    setLocalDraft({
      credentials: {},
      scopes: service.allowedScope ?? [],
      newScope: '',
    });
    setLocalError('');
  }, [service.id, service.allowedScope?.join('\0')]);

  useEffect(() => {
    return () => {
      for (const controller of abortControllersRef.current) {
        controller.abort();
      }
      abortControllersRef.current.clear();
    };
  }, []);

  const effectiveDraft = draft ?? localDraft;
  const effectiveBusy = busy ?? localBusy;
  const effectiveError = error ?? localError;
  const effectiveResult = result ?? localResult;
  const fields = service.credentialFields ?? [];
  const scopeLabel = service.scopeLabel ?? 'tài nguyên';
  const hasScopeSection = Boolean(
    service.scopeCandidates || service.scopeKey || service.scopeLabel || effectiveDraft.scopes.length > 0,
  );
  const canSave =
    fields.length > 0 ||
    (Boolean(service.configured) && (Boolean(service.scopeKey) || Boolean(service.scopeCandidates)));
  const badge = badgeForService(service);
  const previewNote =
    manifest?.previewHints && typeof manifest.previewHints.note === 'string'
      ? manifest.previewHints.note
      : undefined;

  const handleKeyChange = (key: string, value: string) => {
    if (!canEdit) return;
    if (onKeyInputChanged) {
      onKeyInputChanged(key, value);
      return;
    }
    setLocalError('');
    setLocalDraft((prev) => ({
      ...prev,
      credentials: { ...prev.credentials, [key]: value },
    }));
  };

  const handleScopeInputChange = (value: string) => {
    if (!canEdit) return;
    if (onScopeInputChanged) {
      onScopeInputChanged(value);
      return;
    }
    setLocalError('');
    setLocalDraft((prev) => ({ ...prev, newScope: value }));
  };

  const handleAddScope = () => {
    if (!canEdit) return;
    if (onAddScope) {
      onAddScope();
      return;
    }
    const trimmed = effectiveDraft.newScope.trim();
    if (!trimmed) return;
    setLocalError('');
    setLocalDraft((prev) => ({
      ...prev,
      scopes: prev.scopes.includes(trimmed) ? prev.scopes : [...prev.scopes, trimmed],
      newScope: '',
    }));
  };

  const handleRemoveScope = (index: number) => {
    if (!canEdit) return;
    if (onRemoveScope) {
      onRemoveScope(index);
      return;
    }
    setLocalDraft((prev) => ({
      ...prev,
      scopes: prev.scopes.filter((_, i) => i !== index),
    }));
  };

  const handleToggleScope = (value: string) => {
    if (!canEdit || !value) return;
    if (onToggleScopeValue) {
      onToggleScopeValue(value);
      return;
    }
    setLocalDraft((prev) => ({
      ...prev,
      scopes: prev.scopes.includes(value)
        ? prev.scopes.filter((s) => s !== value)
        : [...prev.scopes, value],
    }));
  };

  const handleSave = async () => {
    if (!canSave || !canEdit || effectiveBusy) return;
    if (fields.length === 0 && !service.configured) {
      setLocalError('Dịch vụ này kết nối qua tài khoản; hãy kết nối trước khi lưu phạm vi.');
      return;
    }
    if (onSave) {
      await onSave();
      return;
    }
    const credentials = Object.fromEntries(
      fields.map((field) => [field.key, effectiveDraft.credentials[field.key] ?? '']),
    );
    const scopes = [...effectiveDraft.scopes];
    if (scopes.length === 0) {
      setLocalError(`Cần ít nhất một ${scopeLabel} trước khi lưu.`);
      return;
    }
    const invalidField = fields.find(
      (field) =>
        field.pattern &&
        credentials[field.key] &&
        !new RegExp(field.pattern).test(credentials[field.key]!),
    );
    if (invalidField) {
      setLocalError(`Giá trị '${invalidField.label}' không đúng định dạng.`);
      return;
    }
    const changingKeys = Object.values(credentials).some((v) => v !== '');
    if (fields.length > 0 && (changingKeys || !service.configured) && Object.values(credentials).some((v) => !v.trim())) {
      setLocalError('Muốn đổi khoá, nhập lại đủ các ô khoá.');
      return;
    }

    setLocalError('');
    setLocalBusy('save');
    try {
      const data =
        fields.length > 0 && (changingKeys || !service.configured)
          ? await apiClient.saveCredentials(service.id, credentials, scopes)
          : await apiClient.saveServiceScope(service.id, scopes);
      if (data?.success !== true) {
        throw new Error(data?.error || data?.message || 'Không thể lưu cấu hình');
      }
      setLocalDraft((prev) => ({ ...prev, credentials: {} }));
      setLocalResult({ kind: 'saved', message: 'Đã lưu cấu hình plugin.', time: '' });
      await refresh?.();
    } catch (err) {
      setLocalError(userErrorMessage(err));
    } finally {
      setLocalBusy(undefined);
    }
  };

  const handleTest = async () => {
    if (!service.configured || effectiveBusy) return;
    if (onTest) {
      await onTest();
      return;
    }
    const controller = new AbortController();
    abortControllersRef.current.add(controller);
    const timer = window.setTimeout(
      () => controller.abort(new DOMException('Timeout', 'TimeoutError')),
      10_000,
    );
    setLocalError('');
    setLocalBusy('test');
    try {
      const data = await apiClient.testConnection(service.id, controller.signal);
      if (controller.signal.aborted) throw controller.signal.reason;
      const formatted = /^Successfully connected/.test(data.message)
        ? 'Kết nối tốt'
        : /^Provider rejected/.test(data.message)
          ? 'Khoá truy cập bị từ chối. Vui lòng kiểm tra lại quyền.'
          : data.message === 'Service connection verification failed'
            ? 'Không thể xác nhận kết nối. Kiểm tra lại khoá, quyền và kết nối mạng.'
            : data.message || (data.success ? 'Kết nối tốt' : 'Kiểm tra kết nối thất bại.');
      const suffix = data.success && typeof data.latencyMs === 'number' ? ` (${data.latencyMs} ms)` : '';
      setLocalResult({
        kind: data.success ? 'success' : 'rejected',
        message: `${formatted}${suffix}`,
        time: new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }),
      });
      await refresh?.();
    } catch (err) {
      const timedOut = controller.signal.aborted;
      setLocalResult({
        kind: timedOut ? 'timeout' : 'rejected',
        message: timedOut
          ? 'Không nhận được phản hồi sau 10 giây. Thử lại sau.'
          : userErrorMessage(err),
        time: '',
      });
    } finally {
      window.clearTimeout(timer);
      abortControllersRef.current.delete(controller);
      setLocalBusy(undefined);
    }
  };

  const handleDisconnect = async () => {
    if (!canEdit || effectiveBusy) return;
    if (onDisconnect) {
      await onDisconnect();
      return;
    }
    setLocalError('');
    setLocalBusy('disconnect');
    try {
      const data = await apiClient.disconnectService(service.id);
      if (data?.success !== true) {
        throw new Error('Không thể ngắt kết nối');
      }
      setLocalDraft({ credentials: {}, scopes: [], newScope: '' });
      setLocalResult({ kind: 'saved', message: 'Đã ngắt kết nối dịch vụ.', time: '' });
      await refresh?.();
    } catch (err) {
      setLocalError(userErrorMessage(err));
    } finally {
      setLocalBusy(undefined);
    }
  };

  const onFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSave) return;
    void handleSave();
  };

  const headingId = `${uid}-heading`;
  const scopeInputId = `${uid}-scope-input`;

  return (
    <div data-testid="plugin-connection-panel" className="v3-space-y-6">
      <div className="bg-[#F8F4EE] dark:bg-[#221C18] border border-[#E8E0D6] dark:border-[#3a312a] rounded-xl p-4 v3-space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={headingId} className="font-sans text-sm font-semibold text-[#1a0e08] dark:text-white">
            {service.name}
          </h3>
          <span className={connectionBadgeClass(badge.tone)}>{badge.text}</span>
        </div>
        {service.description ? (
          <p className="text-xs text-[#51463E] dark:text-[#D7CEC4] leading-relaxed">
            {service.description}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#6A5F56]">
          {manifest?.connectMode ? <span>{`Phương thức: ${connectModeLabel(manifest.connectMode)}`}</span> : null}
          {manifest?.category ? <span>{`· Nhóm: ${manifest.category}`}</span> : null}
        </div>
        {previewNote ? (
          <p className="text-xs text-[#6A5F56] italic">{previewNote}</p>
        ) : null}
      </div>

      <form aria-labelledby={headingId} onSubmit={onFormSubmit} className="v3-space-y-6" noValidate>
        {fields.length > 0 ? (
          <fieldset className="v3-space-y-3.5">
            <legend className="text-sm font-bold uppercase tracking-wider text-[#1a0e08] dark:text-white pb-2 border-b border-[#E8E0D6] w-full">
              Khoá truy cập
            </legend>
            {fields.map((field) => {
              const inputId = `${uid}-field-${field.key}`;
              const hintId = `${uid}-hint-${field.key}`;
              const value = effectiveDraft.credentials[field.key] ?? '';
              const fieldInvalid = Boolean(
                field.pattern && value && !new RegExp(field.pattern).test(value),
              );
              const placeholder = service.configured
                ? 'Đã lưu · nhập lại nếu muốn thay'
                : 'Nhập khoá truy cập';
              const lockedClass = !canEdit ? ' bg-neutral-100 cursor-not-allowed' : '';
              return (
                <div key={field.key}>
                  <label
                    htmlFor={inputId}
                    className="block text-xs font-semibold text-[#1a0e08] dark:text-white mb-1.5"
                  >
                    {field.label} <span className="text-[#FF5701]" aria-hidden="true">*</span>
                  </label>
                  {field.type === 'multiline' ? (
                    <textarea
                      id={inputId}
                      name={field.key}
                      rows={3}
                      disabled={!canEdit}
                      value={value}
                      onChange={(e) => handleKeyChange(field.key, e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={placeholder}
                      aria-invalid={fieldInvalid ? 'true' : undefined}
                      aria-describedby={fieldInvalid ? hintId : undefined}
                      className={`w-full text-xs font-mono px-3 py-2 bg-[#F8F4EE] border border-[#E8E0D6] rounded-lg text-[#1a0e08] focus:bg-white focus:border-[#FF5701] transition-all resize-y${lockedClass}`}
                    />
                  ) : (
                    <input
                      type={field.type === 'text' ? 'text' : 'password'}
                      id={inputId}
                      name={field.key}
                      disabled={!canEdit}
                      value={value}
                      onChange={(e) => handleKeyChange(field.key, e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={placeholder}
                      aria-invalid={fieldInvalid ? 'true' : undefined}
                      aria-describedby={fieldInvalid ? hintId : undefined}
                      className={`w-full text-xs sm:text-sm px-3 py-2 bg-[#F8F4EE] border border-[#E8E0D6] rounded-lg text-[#1a0e08] focus:bg-white focus:border-[#FF5701] transition-all${lockedClass}${fieldInvalid ? ' border-rose-400' : ''}`}
                    />
                  )}
                  {fieldInvalid ? (
                    <p id={hintId} className="text-[11px] text-[#DC2626] font-medium mt-1">
                      {`Giá trị '${field.label}' không hợp lệ.`}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </fieldset>
        ) : null}

        {hasScopeSection ? (
          <fieldset className="v3-space-y-4">
            <legend className="text-sm font-bold uppercase tracking-wider text-[#1a0e08] dark:text-white pb-2 border-b border-[#E8E0D6] w-full">
              Phạm vi tài nguyên
            </legend>
            <div className="flex flex-wrap gap-2 min-h-[32px]">
              {effectiveDraft.scopes.length === 0 ? (
                <span className="text-xs text-[#6A5F56] italic py-1">
                  {`Chưa có ${scopeLabel} nào được cấp quyền.`}
                </span>
              ) : (
                effectiveDraft.scopes.map((item, idx) => (
                  <div
                    key={`${idx}-${item}`}
                    className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs bg-[#F8F4EE] border border-[#E8E0D6] text-[#1a0e08] shadow-sm"
                  >
                    <span className="font-mono text-[11px] truncate max-w-[220px]">{item}</span>
                    {canEdit ? (
                      <button
                        type="button"
                        onClick={() => handleRemoveScope(idx)}
                        className="text-[#6A5F56] hover:text-[#DC2626] transition-colors p-0.5 rounded-full hover:bg-neutral-200"
                        aria-label={`Xoá mục ${item}`}
                      >
                        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    ) : null}
                  </div>
                ))
              )}
            </div>

            {service.scopeCandidates && canEdit ? (
              <ScopeCandidatePicker
                serviceId={service.id}
                scopeLabel={scopeLabel}
                credentials={effectiveDraft.credentials}
                selected={effectiveDraft.scopes}
                onToggle={handleToggleScope}
              />
            ) : null}

            {canEdit ? (
              <div className="flex items-center gap-2">
                <div className="flex-1">
                  <label htmlFor={scopeInputId} className="sr-only">
                    {`Thêm ${scopeLabel}`}
                  </label>
                  <input
                    type="text"
                    id={scopeInputId}
                    value={effectiveDraft.newScope}
                    onChange={(e) => handleScopeInputChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddScope();
                      }
                    }}
                    placeholder={`Nhập ${scopeLabel} mới...`}
                    className="w-full text-xs sm:text-sm px-3 py-2 bg-[#F8F4EE] border border-[#E8E0D6] rounded-lg text-[#1a0e08] focus:bg-white focus:border-[#FF5701] transition-all"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleAddScope}
                  aria-label="Thêm"
                  className="px-3.5 py-2 text-xs sm:text-sm font-medium text-[#1a0e08] bg-[#F8F4EE] hover:bg-neutral-200 border border-[#E8E0D6] rounded-lg transition-colors flex-shrink-0"
                >
                  + Thêm
                </button>
              </div>
            ) : null}
          </fieldset>
        ) : null}

        {effectiveError ? (
          <div role="alert" className="text-xs text-[#DC2626] font-medium">
            {effectiveError}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2.5 pt-2 border-t border-[#E8E0D6]">
          {canSave ? (
            <button
              type="submit"
              disabled={!canEdit || Boolean(effectiveBusy)}
              className={PRIMARY_CONNECT_BTN}
            >
              {effectiveBusy === 'save' ? 'Đang lưu...' : 'Lưu thay đổi'}
            </button>
          ) : null}

          <button
            type="button"
            disabled={!service.configured || Boolean(effectiveBusy)}
            onClick={() => void handleTest()}
            className={SECONDARY_ACTION_BTN}
          >
            {effectiveBusy === 'test' ? 'Đang kiểm tra kết nối...' : 'Kiểm tra kết nối'}
          </button>

          {(service.configured || service.connected) && canEdit ? (
            <button
              type="button"
              disabled={Boolean(effectiveBusy)}
              onClick={() => void handleDisconnect()}
              className={DANGER_GHOST_BTN}
            >
              {effectiveBusy === 'disconnect' ? 'Đang ngắt kết nối...' : 'Ngắt kết nối'}
            </button>
          ) : null}
        </div>

        {effectiveResult?.message ? (
          <div
            aria-live="polite"
            className="p-3.5 rounded-xl border border-[#E8E0D6] bg-[#F8F4EE] text-xs text-[#1a0e08]"
          >
            <p className="font-medium">{effectiveResult.message}</p>
            {effectiveResult.time ? (
              <p className="text-[11px] text-[#6A5F56] mt-0.5">
                {`Thời gian ghi nhận: ${effectiveResult.time}`}
              </p>
            ) : null}
          </div>
        ) : null}
      </form>
    </div>
  );
}
