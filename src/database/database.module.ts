import { Global, Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createPool } from 'mysql2/promise';
import type { Pool } from 'mysql2/promise';

export const DB_POOL = Symbol('DB_POOL');

@Global()
@Module({
  providers: [
    {
      provide: DB_POOL,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        createPool({
          host: config.get('DB_HOST', '127.0.0.1'),
          port: Number(config.get('DB_PORT', 3308)),
          user: config.get('DB_USER', 'fourcut'),
          password: config.getOrThrow<string>('DB_PASSWORD'),
          database: config.get('DB_NAME', 'fourcut'),
          timezone: 'Z', // DB 시각은 모두 UTC
        }),
    },
  ],
  exports: [DB_POOL],
})
export class DatabaseModule implements OnApplicationShutdown {
  constructor(@Inject(DB_POOL) private readonly pool: Pool) {}

  async onApplicationShutdown() {
    await this.pool.end();
  }
}
