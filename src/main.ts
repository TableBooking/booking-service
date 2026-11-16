import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureHttp } from './common/http';
import { CONFIG, Settings } from './config';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule);
  configureHttp(app);
  app.enableShutdownHooks();
  const settings = app.get<Settings>(CONFIG);
  await app.listen(settings.port, '0.0.0.0');
  new Logger('Bootstrap').log({ service: settings.service, port: settings.port });
}

bootstrap().catch(() => {
  new Logger('Bootstrap').error('Booking service failed to start; check configuration and key paths');
  process.exitCode = 1;
});
