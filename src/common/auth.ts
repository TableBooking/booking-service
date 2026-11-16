import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { isUUID } from 'class-validator';
import { verify } from 'jsonwebtoken';
import { CONFIG, Settings } from '../config';

export type Role = 'CUSTOMER' | 'STAFF' | 'MANAGER';
export interface Principal { id: string; role: Role; email?: string }
export interface AuthenticatedRequest extends Request { user: Principal; correlationId: string }

@Injectable()
export class JwtGuard implements CanActivate {
  constructor(@Inject(CONFIG) private readonly config: Settings) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = /^Bearer ([^\s]+)$/i.exec(request.headers.authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'A Bearer token is required' });
    let claims;
    try {
      claims = verify(token, this.config.jwtPublicKey, {
        algorithms: ['RS256'], issuer: this.config.jwtIssuer, audience: this.config.jwtAudience,
      });
    } catch {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Invalid or expired access token' });
    }
    if (typeof claims === 'string' || typeof claims.sub !== 'string' || !isUUID(claims.sub)
      || typeof claims.exp !== 'number') {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Invalid access token claims' });
    }
    if (!['CUSTOMER', 'STAFF', 'MANAGER'].includes(claims.role as string)) {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Role is not permitted' });
    }
    request.user = {
      id: claims.sub.toLowerCase(), role: claims.role as Role,
      email: typeof claims.email === 'string' ? claims.email : undefined,
    };
    return true;
  }
}
