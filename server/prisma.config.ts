import { defineConfig } from 'prisma/config';

// Prisma 7 no longer reads .env by itself; load it when present (Docker
// passes the variables through the environment instead). Variables that are
// already set are not overridden.
try {
  process.loadEnvFile();
} catch {
  // no .env file
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    // `prisma generate` (run while building the image) does not need a
    // database, so do not fail when the variable is absent there.
    url: process.env.PRISMA_DATABASE_URL ?? '',
  },
});
