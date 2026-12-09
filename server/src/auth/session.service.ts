/*
 *  Description: This file implements the session service.
 *
 *  Author(s):
 *      Nictheboy Li    <nictheboy@outlook.com>
 *
 */

import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  NotRefreshTokenError,
  RefreshTokenAlreadyUsedError,
  SessionExpiredError,
  SessionRevokedError,
} from './auth.error';
import { AuthService } from './auth.service';
import { Authorization } from './definitions';

@Injectable()
export class SessionService {
  constructor(
    private readonly authService: AuthService,
    private readonly prismaService: PrismaService,
  ) {}

  private readonly defaultSessionValidSeconds = 60 * 60 * 24 * 30 * 12;
  private readonly defaultRefreshTokenValidSeconds = 60 * 60 * 24 * 30;
  private readonly defaultAccessTokenValidSeconds = 15 * 60;

  private getRefreshAuthorization(
    userId: number,
    sessionId: number,
  ): Authorization {
    return {
      userId: userId,
      permissions: [
        {
          authorizedResource: {
            ownedByUser: undefined,
            types: ['auth/session:refresh', 'auth/session:revoke'],
            resourceIds: [sessionId],
          },
          authorizedActions: ['other'],
        },
      ],
    };
  }

  // Returns:
  //     The refresh token of the session.
  async createSession(
    userId: number,
    authorization: Authorization,
    // The refresh token is valid for refreshTokenValidSeconds seconds.
    // By default, it is valid for defaultRefreshTokenValidSeconds seconds.
    refreshTokenValidSeconds: number = this.defaultRefreshTokenValidSeconds,
    sessionValidSeconds: number = this.defaultSessionValidSeconds,
  ): Promise<string> {
    const session = await this.prismaService.session.create({
      data: {
        userId: userId,
        authorization: JSON.stringify(authorization),
        validUntil: new Date(Date.now() + sessionValidSeconds * 1000),
        revoked: false,
        lastRefreshedAt: new Date().getTime(),
      },
    });
    return this.authService.sign(
      this.getRefreshAuthorization(userId, session.id),
      refreshTokenValidSeconds,
    );
  }

  // How long the refresh token that was just replaced stays usable. See refreshSession().
  private readonly reuseSeconds = parseInt(
    process.env.REFRESH_TOKEN_REUSE_SECONDS || '3600',
    10,
  );

  // Rotates the session's refresh token: the token presented is spent and a new one is issued
  // with a fresh access token.
  //
  // The token just replaced is still accepted for reuseSeconds after it was replaced, as long as
  // its successor has not been used: it gets the same successor back, and a fresh access token.
  // A client loses the successor when the response is lost on the way back, when two refreshes
  // (two tabs, two requests) race with the same cookie, or when it dies before the new cookie is
  // saved; a strictly single-use token signed every one of them out, although its session was
  // valid. A token any older, or the replaced one after its successor was used or after the
  // window, is a token presented twice by two parties, so one of them stole it: the session is
  // revoked, and both have to sign in again.
  //
  // Returns:
  //     item1: The current refresh token.
  //     item2: The access token of the session.
  async refreshSession(
    oldRefreshToken: string,
    refreshTokenValidSeconds: number = this.defaultRefreshTokenValidSeconds,
    accessTokenValidSeconds: number = this.defaultAccessTokenValidSeconds,
  ): Promise<[string, string]> {
    const auth = this.authService.verify(oldRefreshToken);
    if (
      auth.permissions.length !== 1 ||
      auth.permissions[0].authorizedResource.resourceIds == undefined ||
      auth.permissions[0].authorizedResource.resourceIds.length !== 1
    ) {
      throw new NotRefreshTokenError();
    }
    const sessionId = auth.permissions[0].authorizedResource.resourceIds[0];
    await this.authService.audit(
      oldRefreshToken,
      'other',
      undefined,
      'auth/session:refresh',
      sessionId,
    );
    const session = await this.prismaService.session.findUnique({
      where: { id: sessionId },
    });
    /* istanbul ignore if */
    if (session == undefined) {
      throw new Error(
        `In an attempt to refresh session with id ${sessionId},\n` +
          `the refresh token is valid, but the session does not exist.\n` +
          `Here are three possible reasons:\n` +
          `1. There is a bug in the code.\n` +
          `2. The database is corrupted.\n` +
          `3. We are under attack.\n` +
          `token: ${oldRefreshToken}`,
      );
    }
    if (new Date() > session.validUntil) {
      throw new SessionExpiredError();
    }
    if (session.revoked) {
      throw new SessionRevokedError();
    }
    const authorization = JSON.parse(session.authorization) as Authorization;
    const oldRefreshTokenSignedAt =
      this.authService.decode(oldRefreshToken).signedAt;
    if (oldRefreshTokenSignedAt < session.lastRefreshedAt) {
      return this.refreshReplaced(
        oldRefreshToken,
        sessionId,
        authorization,
        accessTokenValidSeconds,
      );
    }

    // get the current time before signing to ensure
    // sign time of a refreshToken >= lastRefreshedAt
    const lastRefreshedAt = new Date().getTime();
    const newRefreshToken = this.authService.sign(
      this.getRefreshAuthorization(session.userId, session.id),
      refreshTokenValidSeconds,
    );
    const accessToken = this.authService.sign(
      authorization,
      accessTokenValidSeconds,
    );

    // Only one refresh of the same token rotates: the update applies only while lastRefreshedAt
    // is still the one read above. A refresh that lost the race waits here for the winner's row
    // lock, finds nothing to update, and is then a refresh of the token just replaced.
    const rotated = await this.prismaService.$transaction(async (tx) => {
      const { count } = await tx.session.updateMany({
        where: { id: sessionId, lastRefreshedAt: session.lastRefreshedAt },
        data: { lastRefreshedAt: lastRefreshedAt },
      });
      if (count === 0) return false;
      await tx.sessionRefreshLog.create({
        data: {
          sessionId: session.id,
          oldRefreshToken: oldRefreshToken,
          newRefreshToken: newRefreshToken,
          accessToken: accessToken,
        },
      });
      return true;
    });
    if (!rotated) {
      return this.refreshReplaced(
        oldRefreshToken,
        sessionId,
        authorization,
        accessTokenValidSeconds,
      );
    }
    return [newRefreshToken, accessToken];
  }

  // A refresh with a token that has been replaced: the successor again if this is the token the
  // last rotation replaced, within the window; otherwise the session is revoked.
  private async refreshReplaced(
    oldRefreshToken: string,
    sessionId: number,
    authorization: Authorization,
    accessTokenValidSeconds: number,
  ): Promise<[string, string]> {
    const session = await this.prismaService.session.findUnique({
      where: { id: sessionId },
    });
    const last = await this.prismaService.sessionRefreshLog.findFirst({
      where: { sessionId },
      orderBy: { id: 'desc' },
    });
    if (
      session != undefined &&
      !session.revoked &&
      last != undefined &&
      last.oldRefreshToken === oldRefreshToken &&
      Date.now() - Number(session.lastRefreshedAt) <= this.reuseSeconds * 1000
    ) {
      const accessToken = this.authService.sign(
        authorization,
        accessTokenValidSeconds,
      );
      return [last.newRefreshToken, accessToken];
    }
    await this.prismaService.session.update({
      where: { id: sessionId },
      data: { revoked: true },
    });
    throw new RefreshTokenAlreadyUsedError();
  }

  async revokeSession(refreshToken: string): Promise<void> {
    const auth = this.authService.verify(refreshToken);
    if (
      auth.permissions.length !== 1 ||
      auth.permissions[0].authorizedResource.resourceIds == undefined ||
      auth.permissions[0].authorizedResource.resourceIds.length !== 1
    ) {
      throw new NotRefreshTokenError();
    }
    const sessionId = auth.permissions[0].authorizedResource.resourceIds[0];
    await this.authService.audit(
      refreshToken,
      'other',
      undefined,
      'auth/session:revoke',
      sessionId,
    );
    const ret = await this.prismaService.session.update({
      where: { id: sessionId },
      data: { revoked: true },
    });
    /* istanbul ignore if */
    if (ret == undefined) {
      throw new Error(
        `In an attempt to revoke session with id ${sessionId},\n` +
          `the refresh token is valid, but the session does not exist.\n` +
          `Here are three possible reasons:\n` +
          `1. There is a bug in the code.\n` +
          `2. The database is corrupted.\n` +
          `3. We are under attack.\n` +
          `token: ${refreshToken}`,
      );
    }
  }
}
