import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  RequestMethod,
} from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { map } from 'rxjs';
import type { AuthenticatedRequest } from '../../auth/types/authenticated-request.type';

export const CONTRACT_VALUES_RESTRICTED = 'contract_values_require_finance';

/** Template and agency-wide settings routes: they hold no record's values. */
const WITHOUT_RECORD =
  /^(templates|signature-providers|defaults|adjustment-index)(\/|$)/;
const REDACTED_READS = new Set(['/', ':id']);
const VISIBLE_FIELDS = [
  'id',
  'title',
  'status',
  'documentKind',
  'targetType',
  'targetId',
  'parentContractId',
  'validFrom',
  'validUntil',
  'signedAt',
  'completedAt',
  'cancelledAt',
  'archivedAt',
  'createdAt',
  'updatedAt',
] as const;

/** An allowlist, so a column added later stays hidden until it is listed. */
function withoutValues(record: Record<string, unknown>) {
  return {
    ...Object.fromEntries(VISIBLE_FIELDS.map((key) => [key, record[key]])),
    restricted: true,
    variablesData: {},
    metadata: {},
    generatedHtml: null,
    parties: [],
    documents: [],
    events: [],
  };
}

/**
 * D4 — without the Finance module a contract shows title, status and dates:
 * no values, no documents and no writes (saving a hidden form would wipe it).
 * Record routes are refused unless listed here, so new ones start closed.
 */
@Injectable()
export class ContractValuesInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const handler = context.getHandler();
    const path = Reflect.getMetadata(PATH_METADATA, handler) as string;
    if (request.moduleAccess?.finance || WITHOUT_RECORD.test(path))
      return next.handle();

    if (
      Reflect.getMetadata(METHOD_METADATA, handler) !== RequestMethod.GET ||
      !REDACTED_READS.has(path)
    )
      throw new ForbiddenException({
        code: CONTRACT_VALUES_RESTRICTED,
        message:
          'Este contrato tem valores. Peça o acesso ao módulo Financeiro para abrir documentos ou editar.',
      });

    return next
      .handle()
      .pipe(
        map((body: Record<string, unknown> | Record<string, unknown>[]) =>
          Array.isArray(body) ? body.map(withoutValues) : withoutValues(body),
        ),
      );
  }
}
