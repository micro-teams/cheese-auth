/*
 *  Description: This file implements the EmailService class.
 *               It checks email address and then sends emails.
 *
 *  Author(s):
 *      Nictheboy Li    <nictheboy@outlook.com>
 *
 */

import { MailerService } from '@nestjs-modules/mailer';
import { Injectable } from '@nestjs/common';
import { EmailRuleService } from './email-rule.service';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class EmailService {
  constructor(
    private readonly mailerService: MailerService,
    private readonly emailRuleService: EmailRuleService,
    private readonly configService: ConfigService,
  ) {}

  async sendPasswordResetEmail(
    email: string,
    username: string,
    token: string,
    frontendBaseUrl?: string,
  ): Promise<void> {
    await this.emailRuleService.emailPolicyEnsure(email);
    // Prefer the caller-supplied base URL (derived from the request, so it needs no global
    // config and stays domain-agnostic); fall back to the configured frontendBaseUrl.
    const baseUrl =
      frontendBaseUrl && frontendBaseUrl.trim() !== ''
        ? frontendBaseUrl
        : this.configService.get('frontendBaseUrl');
    const appName = this.configService.get('appName');
    await this.mailerService.sendMail({
      to: email,
      subject: `${appName} Password Reset`,
      template: './password-reset.english.hbs',
      context: {
        appName,
        username,
        resetUrl:
          baseUrl + this.configService.get('passwordResetPath') + token,
      },
    });
  }

  async sendRegisterCode(email: string, code: string): Promise<void> {
    await this.emailRuleService.emailPolicyEnsure(email);
    const appName = this.configService.get('appName');
    await this.mailerService.sendMail({
      to: email,
      subject: `${appName} Register Code`,
      template: './register-code.english.hbs',
      context: {
        appName,
        code,
      },
    });
  }
}
