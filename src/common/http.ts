import { ArgumentsHost, Catch, ExceptionFilter, HttpException, INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isUUID } from 'class-validator';
import { NextFunction, Response } from 'express';
import { AuthenticatedRequest } from './auth';

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(error: unknown, host: ArgumentsHost): void {
    const request = host.switchToHttp().getRequest<AuthenticatedRequest>();
    const response = host.switchToHttp().getResponse<Response>();
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'An unexpected error occurred';
    let details: unknown;
    if (error instanceof HttpException) {
      status = error.getStatus();
      const body = error.getResponse();
      const data = typeof body === 'object' ? body as Record<string, unknown> : { message: body };
      code = typeof data.code === 'string' ? data.code : ({ 400: 'VALIDATION_ERROR', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT', 413: 'PAYLOAD_TOO_LARGE', 503: 'SERVICE_UNAVAILABLE' }[status] ?? 'HTTP_ERROR');
      if (Array.isArray(data.message)) {
        message = 'Request validation failed';
        details = { errors: data.message };
      } else if (typeof data.message === 'string') { message = data.message; }
      if (data.details !== undefined) details = data.details;
    } else {
      const errorCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      if (/^(08|53|57)/.test(errorCode) || ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', '40001', '40P01', '55P03', '57014'].includes(errorCode)
        || (error instanceof Error && /connection timeout|connection terminated|timeout exceeded when trying to connect/i.test(error.message))) {
        status = 503; code = 'SERVICE_UNAVAILABLE'; message = 'Database temporarily unavailable';
      }
      this.logger.error({ code, correlationId: request.correlationId });
    }
    response.status(status).json({ code, message, correlationId: request.correlationId, ...(details === undefined ? {} : { details }) });
  }
}

export function configureHttp(app: INestApplication): void {
  app.use((request: AuthenticatedRequest, response: Response, next: NextFunction) => {
    const gatewayId = request.headers['x-request-id'];
    const supplied = typeof gatewayId === 'string' && isUUID(gatewayId) ? gatewayId : request.headers['x-correlation-id'];
    request.correlationId = typeof supplied === 'string' && isUUID(supplied) ? supplied.toLowerCase() : randomUUID();
    response.setHeader('X-Correlation-Id', request.correlationId);
    next();
  });
  app.useGlobalPipes(new ValidationPipe({
    whitelist: true, forbidNonWhitelisted: true, transform: true,
    validationError: { target: false, value: false },
  }));
  app.useGlobalFilters(new ApiExceptionFilter());
}
