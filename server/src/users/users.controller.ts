/*
 *  Description: This file implements the users controller.
 *               It is responsible for handling the requests to /users/...
 *
 *  Author(s):
 *      Nictheboy Li    <nictheboy@outlook.com>
 *
 */

import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Ip,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  Redirect,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import path from 'node:path';
import { AuthenticationRequiredError } from '../auth/auth.error';
import { AuthService } from '../auth/auth.service';
import {
  AuthToken,
  Guard,
  ResourceId,
  ResourceOwnerIdGetter,
} from '../auth/guard.decorator';
import { SessionService } from '../auth/session.service';
import { UserId } from '../auth/user-id.decorator';
import { BaseResponseDto } from '../common/DTO/base-response.dto';
import { PageDto } from '../common/DTO/page.dto';
import { NoAuth } from '../common/interceptor/token-validate.interceptor';
import {
  FollowResponseDto,
  UnfollowResponseDto,
} from './DTO/follow-unfollow.dto';
import { GetFollowersResponseDto } from './DTO/get-followers.dto';
import { GetUserResponseDto } from './DTO/get-user.dto';
import { LoginRequestDto, LoginResponseDto } from './DTO/login.dto';
import { RefreshTokenResponseDto } from './DTO/refresh-token.dto';
import { RegisterRequestDto, RegisterResponseDto } from './DTO/register.dto';
import {
  ResetPasswordRequestDto,
  ResetPasswordRequestRequestDto,
  ResetPasswordVerifyRequestDto,
  ResetPasswordVerifyResponseDto,
} from './DTO/reset-password.dto';
import {
  SendEmailVerifyCodeRequestDto,
  SendEmailVerifyCodeResponseDto,
} from './DTO/send-email-verify-code.dto';
import {
  UpdateUserRequestDto,
  UpdateUserResponseDto,
} from './DTO/update-user.dto';
import { UsersService } from './users.service';
import { OAuthService } from '../auth/oauth/oauth.service';
import { HttpStatus } from '@nestjs/common';

@Controller('/users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly authService: AuthService,
    private readonly sessionService: SessionService,
    private readonly configService: ConfigService,
    private readonly oauthService: OAuthService,
  ) {}

  // The public origin used to build links we send outside the app (OAuth redirects, the
  // password-reset email). Prefer an explicitly configured frontendBaseUrl, but fall back to
  // the incoming request's own origin (honouring X-Forwarded-Proto/Host behind a proxy) so no
  // global URL has to be configured — the service stays domain-agnostic.
  private resolveFrontendBaseUrl(req: Request): string {
    const configured = this.configService.get<string>('frontendBaseUrl');
    if (configured && configured.trim() !== '') return configured;
    const fwdProto = (req.headers['x-forwarded-proto'] as string | undefined)
      ?.split(',')[0]
      ?.trim();
    const fwdHost = (req.headers['x-forwarded-host'] as string | undefined)
      ?.split(',')[0]
      ?.trim();
    const proto = fwdProto || req.protocol;
    const host = fwdHost || req.get('host');
    return `${proto}://${host}`;
  }

  @ResourceOwnerIdGetter('user')
  async getUserOwner(userId: number): Promise<number | undefined> {
    return userId;
  }

  // OAuth相关接口 - 从OAuthController移过来
  @Get('auth/oauth/providers')
  @NoAuth()
  getOAuthProviders() {
    return {
      code: HttpStatus.OK,
      message: 'OAuth providers retrieved',
      data: this.oauthService.getProvidersConfig(),
    };
  }

  @Get('auth/oauth/login/:providerId')
  @NoAuth()
  @Redirect()
  oauthLogin(
    @Param('providerId') providerId: string,
    @Query('state') state?: string,
    @Query('access_type') accessType?: string,
  ) {
    const provider = this.oauthService.getProvider(providerId);
    if (!provider) {
      throw new NotFoundException(`OAuth provider '${providerId}' not found`);
    }

    const authUrl = provider.getAuthorizationUrl(state, accessType);
    return { url: authUrl };
  }

  @Get('auth/oauth/callback/:providerId')
  @NoAuth()
  async oauthCallback(
    @Param('providerId') providerId: string,
    @Query('code') code: string,
    @Query('state') state: string,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const provider = this.oauthService.getProvider(providerId);
    if (!provider) {
      throw new NotFoundException(`OAuth provider '${providerId}' not found`);
    }

    try {
      // 获取访问令牌
      const accessToken = await provider.handleCallback(code, state);

      // 获取用户信息
      const userInfo = await provider.getUserInfo(accessToken);

      // 调用用户服务进行OAuth登录/注册
      const [userDto, refreshToken] = await this.usersService.loginWithOAuth(
        providerId,
        userInfo,
        ip,
        userAgent,
      );

      // 刷新会话
      const [newRefreshToken, jwtToken] =
        await this.sessionService.refreshSession(refreshToken);
      const newRefreshTokenExpire = new Date(
        this.authService.decode(newRefreshToken).validUntil,
      );

      // 重定向到前端应用的页面
      const frontendRedirectUrl = new URL(
        this.resolveFrontendBaseUrl(req),
      );
      frontendRedirectUrl.pathname = this.configService.getOrThrow(
        'frontendOAuthSuccessPath',
      );
      frontendRedirectUrl.searchParams.append('token', jwtToken);

      // 获取用户记录来获取邮箱
      const user = await this.usersService.findUserRecordOrThrow(userDto.id);
      // 始终传递email参数给前端，方便用户知道自己的邮箱
      frontendRedirectUrl.searchParams.append('email', user.email);

      return res
        .cookie('REFRESH_TOKEN', newRefreshToken, {
          httpOnly: true,
          sameSite: 'lax',
          secure: this.configService.get('nodeEnv') === 'production',
          path: path.posix.join(
            this.configService.getOrThrow('cookieBasePath'),
            'users/auth',
          ),
          expires: new Date(newRefreshTokenExpire),
        })
        .redirect(frontendRedirectUrl.toString());
    } catch (error: any) {
      // 错误处理
      const errorUrl = new URL(
        this.resolveFrontendBaseUrl(req),
      );
      errorUrl.pathname = this.configService.getOrThrow(
        'frontendOAuthErrorPath',
      );
      errorUrl.searchParams.append('error', error.message);
      errorUrl.searchParams.append('provider', providerId); // Optionally add provider info
      return res.redirect(errorUrl.toString());
    }
  }

  // 原有的用户控制器端点
  @Post('/verify/email')
  @NoAuth()
  async sendRegisterEmailCode(
    @Body() { email }: SendEmailVerifyCodeRequestDto,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<SendEmailVerifyCodeResponseDto> {
    await this.usersService.sendRegisterEmailCode(email, ip, userAgent);
    return {
      code: 201,
      message: 'Send email successfully.',
    };
  }

  @Post('/')
  @NoAuth()
  async register(
    @Body()
    { username, nickname, password, email, emailCode }: RegisterRequestDto,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
    @Res() res: Response,
  ): Promise<Response> {
    const userDto = await this.usersService.register(
      username,
      nickname,
      password,
      email,
      emailCode,
      ip,
      userAgent,
    );
    const [, refreshToken] = await this.usersService.login(
      username,
      password,
      ip,
      userAgent,
    );
    const [newRefreshToken, accessToken] =
      await this.sessionService.refreshSession(refreshToken);
    const newRefreshTokenExpire = new Date(
      this.authService.decode(newRefreshToken).validUntil,
    );
    const data: RegisterResponseDto = {
      code: 201,
      message: 'Register successfully.',
      data: {
        user: userDto,
        accessToken,
      },
    };
    return res
      .cookie('REFRESH_TOKEN', newRefreshToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: this.configService.get('nodeEnv') === 'production',
        path: path.posix.join(
          this.configService.getOrThrow('cookieBasePath'),
          'users/auth',
        ),
        expires: new Date(newRefreshTokenExpire),
      })
      .json(data);
  }

  @Post('/auth/login')
  @NoAuth()
  async login(
    @Body() { username, password }: LoginRequestDto,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
    @Res() res: Response,
  ): Promise<Response> {
    const [userDto, refreshToken] = await this.usersService.login(
      username,
      password,
      ip,
      userAgent,
    );
    const [newRefreshToken, accessToken] =
      await this.sessionService.refreshSession(refreshToken);
    const newRefreshTokenExpire = new Date(
      this.authService.decode(newRefreshToken).validUntil,
    );
    const data: LoginResponseDto = {
      code: 201,
      message: 'Login successfully.',
      data: {
        user: userDto,
        accessToken,
      },
    };
    console.log(this.configService.get('cookieBasePath'));
    return res
      .cookie('REFRESH_TOKEN', newRefreshToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: this.configService.get('nodeEnv') === 'production',
        path: path.posix.join(
          this.configService.getOrThrow('cookieBasePath'),
          'users/auth',
        ),
        expires: new Date(newRefreshTokenExpire),
      })
      .json(data);
  }

  @Post('/auth/refresh-token')
  @NoAuth()
  async refreshToken(
    @Headers('cookie') cookieHeader: string,
    @Res() res: Response,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<Response> {
    if (cookieHeader == undefined) {
      throw new AuthenticationRequiredError();
    }
    const cookies = cookieHeader.split(';').map((cookie) => cookie.trim());
    const refreshTokenCookie = cookies.find((cookie) =>
      cookie.startsWith('REFRESH_TOKEN='),
    );
    if (refreshTokenCookie == undefined) {
      throw new AuthenticationRequiredError();
    }
    const refreshToken = refreshTokenCookie.split('=')[1];
    const [newRefreshToken, accessToken] =
      await this.sessionService.refreshSession(refreshToken);
    const newRefreshTokenExpire = new Date(
      this.authService.decode(newRefreshToken).validUntil,
    );
    const decodedAccessToken = this.authService.decode(accessToken);
    const userDto = await this.usersService.getUserDtoById(
      decodedAccessToken.authorization.userId,
      ip,
      decodedAccessToken.authorization.userId,
      userAgent,
    );
    const data: RefreshTokenResponseDto = {
      code: 201,
      message: 'Refresh token successfully.',
      data: {
        accessToken: accessToken,
        user: userDto,
      },
    };
    return res
      .cookie('REFRESH_TOKEN', newRefreshToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: this.configService.get('nodeEnv') === 'production',
        path: path.posix.join(
          this.configService.getOrThrow('cookieBasePath'),
          'users/auth',
        ),
        expires: new Date(newRefreshTokenExpire),
      })
      .json(data);
  }

  @Post('/auth/logout')
  @NoAuth()
  async logout(
    @Headers('cookie') cookieHeader: string,
  ): Promise<BaseResponseDto> {
    if (cookieHeader == undefined) {
      throw new AuthenticationRequiredError();
    }
    const cookies = cookieHeader.split(';').map((cookie) => cookie.trim());
    const refreshTokenCookie = cookies.find((cookie) =>
      cookie.startsWith('REFRESH_TOKEN='),
    );
    if (refreshTokenCookie == undefined) {
      throw new AuthenticationRequiredError();
    }
    const refreshToken = refreshTokenCookie.split('=')[1];
    await this.sessionService.revokeSession(refreshToken);
    return {
      code: 201,
      message: 'Logout successfully.',
    };
  }

  @Post('/recover/password/request')
  @NoAuth()
  async sendResetPasswordEmail(
    @Body() { email }: ResetPasswordRequestRequestDto,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
    @Req() req: Request,
  ): Promise<ResetPasswordRequestDto> {
    await this.usersService.sendResetPasswordEmail(
      email,
      ip,
      userAgent,
      this.resolveFrontendBaseUrl(req),
    );
    return {
      code: 201,
      message: 'Send email successfully.',
    };
  }

  @Post('/recover/password/verify')
  @NoAuth()
  async verifyAndResetPassword(
    @Body() { token, new_password }: ResetPasswordVerifyRequestDto,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<ResetPasswordVerifyResponseDto> {
    await this.usersService.verifyAndResetPassword(
      token,
      new_password,
      ip,
      userAgent,
    );
    return {
      code: 201,
      message: 'Reset password successfully.',
    };
  }

  @Get('/me')
  @Guard('query', 'user')
  async getMe(
    @Headers('Authorization') @AuthToken() auth: string | undefined,
    @UserId(true) @ResourceId() userId: number,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<GetUserResponseDto> {
    const userDto = await this.usersService.getUserDtoById(
      userId,
      ip,
      userId,
      userAgent,
    );
    return {
      code: 200,
      message: 'Query current user successfully.',
      data: {
        user: userDto,
      },
    };
  }

  @Get('/:id')
  @Guard('query', 'user')
  async getUser(
    @Param('id', ParseIntPipe) @ResourceId() id: number,
    @Headers('Authorization') @AuthToken() auth: string | undefined,
    @UserId() viewerId: number | undefined,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<GetUserResponseDto> {
    const user = await this.usersService.getUserDtoById(
      id,
      ip,
      viewerId,
      userAgent,
    );
    return {
      code: 200,
      message: 'Query user successfully.',
      data: {
        user: user,
      },
    };
  }

  @Get('/')
  @Guard('enumerate', 'user')
  async getUsers(
    @Query()
    { page_start: pageStart, page_size: pageSize }: PageDto,
    @Headers('Authorization') @AuthToken() auth: string | undefined,
    @UserId() viewerId: number | undefined,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<GetFollowersResponseDto> {
    if (pageSize == undefined || pageSize == 0) pageSize = 20;
    const [users, page] = await this.usersService.getUsers(
      pageStart,
      pageSize,
      viewerId,
      ip,
      userAgent,
    );
    return {
      code: 200,
      message: 'Query users successfully.',
      data: {
        users: users,
        page: page,
      },
    };
  }

  @Put('/:id')
  @Guard('modify-profile', 'user')
  async updateUser(
    @Param('id', ParseIntPipe) @ResourceId() id: number,
    @Body() { nickname, intro, avatarId }: UpdateUserRequestDto,
    @Headers('Authorization') @AuthToken() auth: string | undefined,
  ): Promise<UpdateUserResponseDto> {
    await this.usersService.updateUserProfile(id, nickname, intro, avatarId);
    return {
      code: 200,
      message: 'Update user successfully.',
    };
  }

  @Post('/:id/followers')
  @Guard('follow', 'user')
  async followUser(
    @Param('id', ParseIntPipe) @ResourceId() id: number,
    @Headers('Authorization') @AuthToken() auth: string | undefined,
    @UserId(true) userId: number,
  ): Promise<FollowResponseDto> {
    await this.usersService.addFollowRelationship(userId, id);
    return {
      code: 201,
      message: 'Follow user successfully.',
      data: {
        follow_count: await this.usersService.getFollowingCount(userId),
      },
    };
  }

  @Delete('/:id/followers')
  @Guard('unfollow', 'user')
  async unfollowUser(
    @Param('id', ParseIntPipe) @ResourceId() id: number,
    @Headers('Authorization') @AuthToken() auth: string | undefined,
    @UserId(true) userId: number,
  ): Promise<UnfollowResponseDto> {
    await this.usersService.deleteFollowRelationship(userId, id);
    return {
      code: 200,
      message: 'Unfollow user successfully.',
      data: {
        follow_count: await this.usersService.getFollowingCount(userId),
      },
    };
  }

  @Get('/:id/followers')
  @Guard('enumerate-followers', 'user')
  async getFollowers(
    @Param('id', ParseIntPipe) @ResourceId() id: number,
    @Query()
    { page_start: pageStart, page_size: pageSize }: PageDto,
    @Headers('Authorization') @AuthToken() auth: string | undefined,
    @UserId() viewerId: number | undefined,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<GetFollowersResponseDto> {
    if (pageSize == undefined || pageSize == 0) pageSize = 20;
    const [followers, page] = await this.usersService.getFollowers(
      id,
      ip,
      pageStart,
      pageSize,
      viewerId,
      userAgent,
    );
    return {
      code: 200,
      message: 'Query followers successfully.',
      data: {
        users: followers,
        page: page,
      },
    };
  }

  @Get('/:id/follow/users')
  @Guard('enumerate-followed-users', 'user')
  async getFollowees(
    @Param('id', ParseIntPipe) @ResourceId() id: number,
    @Query()
    { page_start: pageStart, page_size: pageSize }: PageDto,
    @Headers('Authorization') @AuthToken() auth: string | undefined,
    @UserId() viewerId: number | undefined,
    @Ip() ip: string,
    @Headers('User-Agent') userAgent: string | undefined,
  ): Promise<GetFollowersResponseDto> {
    if (pageSize == undefined || pageSize == 0) pageSize = 20;
    const [followees, page] = await this.usersService.getFollowees(
      id,
      ip,
      pageStart,
      pageSize,
      viewerId,
      userAgent,
    );
    return {
      code: 200,
      message: 'Query followees successfully.',
      data: {
        users: followees,
        page: page,
      },
    };
  }
}
