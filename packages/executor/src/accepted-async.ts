import {
  isExternalToolName,
  isPlainObject,
  sanitizeExternalReceiptLocation,
  truncateExternalProjection,
  truncateUtf8Text,
  type AcceptedAsyncReceiptDetails,
  type OpenApiToolOutputEnvelope,
} from '@wap/tool-schemas';
import type { StepErrorDetail } from './types.js';

const MAX_LOCATION_BYTES = 512;
const MAX_RETRY_AFTER_BYTES = 128;
const MAX_ID_BYTES = 256;
const MAX_PREVIEW_BYTES = 2048;

export function isAcceptedAsyncEnvelope(
  output: unknown,
): output is OpenApiToolOutputEnvelope & { deliveryState: 'accepted_async' } {
  if (!isPlainObject(output)) {
    return false;
  }
  if (output.deliveryState !== 'accepted_async') {
    return false;
  }
  return output.statusCode === undefined || output.statusCode === 202;
}

export function isAcceptedAsync(error: StepErrorDetail | unknown): boolean {
  if (error === null || typeof error !== 'object' || Array.isArray(error)) {
    return false;
  }
  const errObj = error as Record<string, unknown>;
  if (errObj.code === 'ACCEPTED_ASYNC' || errObj.deliveryState === 'accepted_async') {
    return true;
  }
  const details = errObj.details;
  if (details !== null && typeof details === 'object' && !Array.isArray(details)) {
    const detObj = details as Record<string, unknown>;
    return (
      detObj.code === 'ACCEPTED_ASYNC' ||
      detObj.deliveryState === 'accepted_async'
    );
  }
  return false;
}

export function isStopOnlyUnknownStep(step: {
  tool?: string;
  status?: string;
  error?: unknown;
}): boolean {
  if (!step || typeof step !== 'object') {
    return false;
  }
  if (isAcceptedAsync(step.error)) {
    return true;
  }
  return (
    step.status === 'unknown' &&
    typeof step.tool === 'string' &&
    isExternalToolName(step.tool)
  );
}

function mergeReceiptSource(input: unknown): Record<string, unknown> | null {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return null;
  }
  const obj = input as Record<string, unknown>;
  const details =
    obj.details !== null && typeof obj.details === 'object' && !Array.isArray(obj.details)
      ? (obj.details as Record<string, unknown>)
      : null;
  return details ? { ...obj, ...details } : obj;
}

export function buildAcceptedAsyncReceiptDetails(
  output: unknown,
): AcceptedAsyncReceiptDetails & Record<string, unknown> {
  const details: AcceptedAsyncReceiptDetails & Record<string, unknown> = {
    code: 'ACCEPTED_ASYNC',
    deliveryState: 'accepted_async',
    requestSent: true,
    statusCode: 202,
  };
  const src = mergeReceiptSource(output);
  if (!src) {
    return details;
  }
  if (typeof src.location === 'string' && src.location.trim().length > 0) {
    const safeLocation = sanitizeExternalReceiptLocation(src.location, {
      maxBytes: MAX_LOCATION_BYTES,
    });
    if (safeLocation !== undefined) {
      details.location = safeLocation;
    }
  }
  if (typeof src.retryAfter === 'string' && src.retryAfter.trim().length > 0) {
    details.retryAfter = truncateUtf8Text(src.retryAfter.trim(), MAX_RETRY_AFTER_BYTES).text;
  }
  if (typeof src.retryAfterSec === 'number' && Number.isFinite(src.retryAfterSec)) {
    details.retryAfterSec = src.retryAfterSec;
  }
  if (typeof src.jobId === 'string' && src.jobId.trim().length > 0) {
    details.jobId = truncateUtf8Text(src.jobId.trim(), MAX_ID_BYTES).text;
  }
  if (typeof src.requestId === 'string' && src.requestId.trim().length > 0) {
    details.requestId = truncateUtf8Text(src.requestId.trim(), MAX_ID_BYTES).text;
  }
  if (src.preview !== undefined) {
    details.preview = truncateExternalProjection(src.preview, MAX_PREVIEW_BYTES).value;
  }
  return details;
}

export function buildAcceptedAsyncError(output?: unknown, customMessage?: string): StepErrorDetail {
  return {
    category: 'UNKNOWN',
    message:
      typeof customMessage === 'string' && customMessage.trim().length > 0
        ? customMessage
        : 'External request accepted asynchronously (HTTP 202 Accepted); outcome is unknown and requires reconciliation.',
    retryable: false,
    details: buildAcceptedAsyncReceiptDetails(output),
  };
}
