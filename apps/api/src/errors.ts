export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string = 'error',
    /** Extra safe-to-show data for the client, for example the lead a duplicate matched. */
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Resource') => new HttpError(404, `${what} not found`, 'not_found');
export const forbidden = (msg = 'You do not have permission to do that') => new HttpError(403, msg, 'forbidden');
export const unauthorized = (msg = 'Authentication required') => new HttpError(401, msg, 'unauthorized');
export const conflict = (msg: string, details?: unknown, code = 'conflict') => new HttpError(409, msg, code, details);
export const badRequest = (msg: string) => new HttpError(400, msg, 'bad_request');
