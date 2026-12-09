import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Avatar, AvatarType } from '@prisma/client';
import { Mutex } from 'async-mutex';
import { readdirSync } from 'fs';
import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { PrismaService } from '../common/prisma/prisma.service';
import { AvatarNotFoundError, InvalidImageError } from './avatars.error';

// The longest side, in pixels, of an uploaded avatar as it is kept. 512 is the largest size
// avatars are commonly shown at (2x of 256), and a 512 px JPEG is tens of kilobytes: an avatar
// is fetched by every client that shows the face, so an upload kept as it came, a phone photo of
// several megabytes, made every one of them download megabytes for one small face.
export const AVATAR_SIDE = 512;

// Reencodes an uploaded picture as an avatar, in a new file next to it, and removes the upload.
// The picture is turned upright by its EXIF orientation and shrunk to fit AVATAR_SIDE (a smaller
// one keeps its size); its metadata, location included, is dropped. An opaque picture becomes a
// JPEG, one with transparency a PNG, and an animated GIF stays an animated GIF.
// Returns the new file's path and name. Throws InvalidImageError when the upload is not an image.
export async function shrinkAvatar(
  path: string,
): Promise<{ path: string; filename: string }> {
  try {
    // failOn 'error': a picture with a recoverable flaw (a truncated JPEG, a bad marker) that
    // every viewer shows anyway is shrunk rather than refused.
    const meta = await sharp(path, { failOn: 'error' }).metadata();
    const animated = meta.format === 'gif' && (meta.pages ?? 1) > 1;
    let image = sharp(path, { animated, failOn: 'error' })
      .rotate()
      .resize(AVATAR_SIDE, AVATAR_SIDE, {
        fit: 'inside',
        withoutEnlargement: true,
      });
    let ext: string;
    if (animated) {
      image = image.gif();
      ext = 'gif';
    } else if (meta.hasAlpha) {
      image = image.png({ compressionLevel: 9 });
      ext = 'png';
    } else {
      image = image.jpeg({ quality: 85, mozjpeg: true });
      ext = 'jpg';
    }
    const filename = `${randomUUID()}.${ext}`;
    const shrunk = join(dirname(path), filename);
    await image.toFile(shrunk);
    return { path: shrunk, filename };
  } catch (e) {
    new Logger('AvatarsService').warn(`upload refused: ${String(e)}`);
    throw new InvalidImageError();
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

@Injectable()
export class AvatarsService implements OnModuleInit {
  constructor(private readonly prismaService: PrismaService) {}
  private mutex = new Mutex();
  private initialized: boolean = false;

  async onModuleInit(): Promise<void> {
    await this.mutex.runExclusive(async () => {
      if (!this.initialized) {
        await this.initialize();
        this.initialized = true;
      }
    });
  }
  private async initialize(): Promise<void> {
    const sourcePath = join(__dirname, '../resources/avatars');

    const avatarFiles = readdirSync(sourcePath);
    /* istanbul ignore if */
    if (!process.env.DEFAULT_AVATAR_NAME) {
      throw new Error(
        'DEFAULT_AVATAR_NAME environment variable is not defined',
      );
    }
    const defaultAvatarName = process.env.DEFAULT_AVATAR_NAME;

    const defaultAvatarPath = join(sourcePath, defaultAvatarName);

    // Before one test run, the table is ether empty or has the default avatar
    // so the test will not cover all branches.
    // However, the test will cover all branches in the second run.
    // So we ignore the coverage for this part.
    /* istanbul ignore next */
    await this.prismaService.$transaction(async (prismaClient) => {
      // Lock the table to prevent multiple initializations in testing
      // The SQL syntax is for PostgreSQL, so it may need to be changed for other databases
      prismaClient.$executeRaw`LOCK TABLE "avatar" IN ACCESS EXCLUSIVE MODE`;
      const defaultAvatar = await this.prismaService.avatar.findFirst({
        where: {
          avatarType: AvatarType.default,
        },
      });

      if (!defaultAvatar) {
        await this.prismaService.avatar.create({
          data: {
            url: defaultAvatarPath,
            name: defaultAvatarName,
            avatarType: AvatarType.default,
            usageCount: 0,
            createdAt: new Date(),
          },
        });
      }
      const predefinedAvatar = await this.prismaService.avatar.findFirst({
        where: {
          avatarType: AvatarType.predefined,
        },
      });
      if (!predefinedAvatar) {
        const predefinedAvatars = avatarFiles.filter(
          (file) => file !== defaultAvatarName,
        );
        if (predefinedAvatars.length === 0) {
          throw new Error('no predefined avatars found');
        }
        await Promise.all(
          predefinedAvatars.map(async (name) => {
            const avatarPath = join(sourcePath, name);
            await this.prismaService.avatar.create({
              data: {
                url: avatarPath,
                name,
                avatarType: AvatarType.predefined,
                usageCount: 0,
                createdAt: new Date(),
              },
            });
          }),
        );
      }
    });
  }

  async save(uploaded: string): Promise<Avatar> {
    const { path, filename } = await shrinkAvatar(uploaded);
    return this.prismaService.avatar.create({
      data: {
        url: path,
        name: filename,
        avatarType: AvatarType.upload,
        usageCount: 0,
        createdAt: new Date(),
      },
    });
  }
  async getOne(avatarId: number): Promise<Avatar> {
    const file = await this.prismaService.avatar.findUnique({
      where: {
        id: avatarId,
      },
    });
    if (file == undefined) throw new AvatarNotFoundError(avatarId);
    return file;
  }
  async getAvatarPath(avatarId: number): Promise<string> {
    const file = await this.prismaService.avatar.findUnique({
      where: {
        id: avatarId,
      },
    });
    if (file == undefined) throw new AvatarNotFoundError(avatarId);
    return file.url;
  }

  async getDefaultAvatarId(): Promise<number> {
    const defaultAvatar = await this.prismaService.avatar.findFirst({
      where: {
        avatarType: AvatarType.default,
      },
    });
    if (defaultAvatar == undefined) throw new Error('Default avatar not found');

    const defaultAvatarId = defaultAvatar.id;
    return defaultAvatarId;
  }

  async getPreDefinedAvatarIds(): Promise<number[]> {
    const PreDefinedAvatars = await this.prismaService.avatar.findMany({
      where: {
        avatarType: AvatarType.predefined,
      },
    });
    const PreDefinedAvatarIds = PreDefinedAvatars.map(
      (PreDefinedAvatars) => PreDefinedAvatars.id,
    );
    return PreDefinedAvatarIds;
  }

  async plusUsageCount(avatarId: number): Promise<void> {
    if ((await this.isAvatarExists(avatarId)) == false)
      throw new AvatarNotFoundError(avatarId);
    await this.prismaService.avatar.update({
      where: {
        id: avatarId,
      },
      data: {
        usageCount: {
          increment: 1,
        },
      },
    });
  }

  async minusUsageCount(avatarId: number): Promise<void> {
    if ((await this.isAvatarExists(avatarId)) == false)
      throw new AvatarNotFoundError(avatarId);
    await this.prismaService.avatar.update({
      where: {
        id: avatarId,
      },
      data: {
        usageCount: {
          decrement: 1,
        },
      },
    });
  }

  async isAvatarExists(avatarId: number): Promise<boolean> {
    return (
      (await this.prismaService.avatar.count({
        where: {
          id: avatarId,
        },
      })) > 0
    );
  }
}
