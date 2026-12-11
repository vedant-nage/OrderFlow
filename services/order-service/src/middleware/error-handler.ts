import type { ErrorRequestHandler } from 'express';
import { AppError } from '../errors/app-error';

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  request,
  response,
  _next,
) => {
  if (error instanceof AppError) {
    response.status(error.statusCode).json({
      error: error.message,
      code: error.code,
      requestId: request.id,
    });
    return;
  }

  if (
    error &&
    typeof error === 'object' &&
    'type' in error &&
    error.type === 'entity.parse.failed'
  ) {
    response.status(400).json({
      error: 'Request body contains invalid JSON',
      code: 'INVALID_JSON',
      requestId: request.id,
    });
    return;
  }

  request.log?.error({ err: error }, 'Unhandled request error');
  response.status(500).json({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    requestId: request.id,
  });
};