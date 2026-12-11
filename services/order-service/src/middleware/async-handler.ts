import type { Request, RequestHandler, Response } from 'express';

type AsyncController = (
  request: Request,
  response: Response,
) => Promise<unknown>;

export function asyncHandler(controller: AsyncController): RequestHandler {
  return (request, response, next) => {
    Promise.resolve(controller(request, response)).catch(next);
  };
}
