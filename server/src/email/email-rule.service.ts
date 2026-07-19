/*
 *  Description: This file implements the EmailRuleService class.
 *               It is used to determine whether a given email address is valid.
 *
 *  Author(s):
 *      Nictheboy Li    <nictheboy@outlook.com>
 *
 */

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isEmail } from 'class-validator';
import { InvalidEmailAddressError } from '../users/users.error';
import { EmailPolicyViolationError } from './email.error';

@Injectable()
export class EmailRuleService {
  // Any valid email address is accepted by default (domain-agnostic). Set
  // EMAIL_ALLOWED_SUFFIX (e.g. "@example.com") to restrict registration to one
  // domain; leave it unset/empty to allow all.
  readonly emailSuffix: string;

  constructor(private readonly configService: ConfigService) {
    this.emailSuffix = (
      this.configService.get<string>('EMAIL_ALLOWED_SUFFIX') || ''
    ).trim();
  }

  async isEmailSuffixSupported(email: string): Promise<boolean> {
    if (this.emailSuffix === '') return true; // no restriction configured
    return email.endsWith(this.emailSuffix);
  }

  get emailSuffixRule(): string {
    return this.emailSuffix === ''
      ? 'Any valid email address is supported.'
      : `Only ${this.emailSuffix} is supported currently.`;
  }

  async emailPolicyEnsure(email: string): Promise<void> {
    if (isEmail(email) == false) throw new InvalidEmailAddressError(email);

    // Double check the email policy
    // Although the email policy is checked in UsersService, it is still not a bad thing to check it here.
    if ((await this.isEmailSuffixSupported(email)) == false)
      throw new EmailPolicyViolationError(email);
  }
}
