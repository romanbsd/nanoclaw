export type GatewayErrorCode =
  | 'not-found'
  | 'conflict'
  | 'invalid-arguments'
  | 'capacity'
  | 'forbidden'
  | 'gateway-error';

export class GatewayError extends Error {
  constructor(
    readonly code: GatewayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export function normalizeGatewayError(error: unknown): GatewayError {
  if (error instanceof GatewayError) return error;
  return new GatewayError('gateway-error', error instanceof Error ? error.message : String(error));
}
