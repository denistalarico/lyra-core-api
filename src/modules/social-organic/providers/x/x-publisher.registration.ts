import { Injectable, type OnModuleInit } from '@nestjs/common';
import { SocialPublisherRegistry } from '../social-publisher.registry';
import { XPublisherAdapter } from './x-publisher.adapter';

/** Registers the adapter. Execution stays behind `SOCIAL_PUBLICATION_X_ENABLED`. */
@Injectable()
export class XPublisherRegistration implements OnModuleInit {
  constructor(
    private readonly registry: SocialPublisherRegistry,
    private readonly adapter: XPublisherAdapter,
  ) {}

  onModuleInit(): void {
    this.registry.register(this.adapter);
  }
}
