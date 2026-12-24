export class EasyEdaError extends Error {
  constructor(code, message, detail) {
    super(`${code}: ${message}`);
    this.name = 'EasyEdaError';
    this.code = code;
    this.detail = detail;
  }
}

export function fail(code, message, detail) {
  throw new EasyEdaError(code, message, detail);
}

export function asError(error) {
  if (error instanceof EasyEdaError) return error;
  return new EasyEdaError('EASYEDA_ERROR', error instanceof Error ? error.message : String(error));
}
