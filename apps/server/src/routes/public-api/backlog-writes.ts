import { ApiAddBacklogItemRequest, ApiDropBacklogItemRequest, ApiEditBacklogItemRequest } from '@aom/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthSession } from '../../auth/sessions.ts';
import {
  addBacklogItemAs,
  type BacklogWriter,
  dropBacklogItemAs,
  editBacklogItemAs,
} from '../../commands/backlog.ts';
import type { OrgKeyAuth } from '../../commands/org-keys.ts';
import type { Ctx } from '../../context.ts';
import { HttpError, notFound } from '../../errors.ts';
import { registerWrite } from '../public-api-write.ts';
import { toBacklogItem } from './project-dto.ts';
import { ProjectParams } from './read-projects.ts';
import { backlogItemSubject, projectSubject } from './resolve.ts';

const ItemParams = z.object({ itemId: z.uuid() });

const writer = (key: OrgKeyAuth, operator: AuthSession['user']): BacklogWriter => ({
  kind: 'api_key',
  operator,
  keyId: key.keyId,
});

/** The command's 404 is the operation's code and `backlog_not_open` is `not_open` (API-1 8.2); others pass through. */
export const mapBacklogError =
  (notFoundCode: string) =>
  (e: unknown): never => {
    if (e instanceof HttpError && e.status === 404) throw notFound(e.message, notFoundCode);
    if (e instanceof HttpError && e.code === 'backlog_not_open')
      throw new HttpError(409, 'not_open', e.message);
    throw e;
  };

/**
 * Backlog writes of the public API: add, edit (reorder is a priority change) and drop, through the web commands as
 * the key's operator user with the key writer check. Park and link are not part of this set.
 */
export function backlogWriteRoutes(ctx: Ctx) {
  return async (fastify: FastifyInstance) => {
    registerWrite(
      fastify,
      ctx,
      'backlog.add',
      async ({ ctx, req, key, operator }) => {
        const { projectId } = req.params as { projectId: string };
        await projectSubject(ctx, key, projectId);
        const body = ApiAddBacklogItemRequest.parse(req.body);
        const item = await addBacklogItemAs(ctx, writer(key, operator), projectId, {
          ...body,
          flagged: false,
        }).catch(mapBacklogError('project_not_found'));
        return { status: 201, body: toBacklogItem(item), location: `/api/v1/backlog/${item.id}` };
      },
      { schema: { params: ProjectParams, body: ApiAddBacklogItemRequest } },
    );

    registerWrite(
      fastify,
      ctx,
      'backlog.edit',
      async ({ ctx, req, key, operator }) => {
        const { itemId } = req.params as { itemId: string };
        await backlogItemSubject(ctx, key, itemId);
        const patch = ApiEditBacklogItemRequest.parse(req.body);
        const item = await editBacklogItemAs(ctx, writer(key, operator), itemId, patch).catch(
          mapBacklogError('backlog_item_not_found'),
        );
        return { body: toBacklogItem(item) };
      },
      { schema: { params: ItemParams, body: ApiEditBacklogItemRequest } },
    );

    registerWrite(
      fastify,
      ctx,
      'backlog.drop',
      async ({ ctx, req, key, operator }) => {
        const { itemId } = req.params as { itemId: string };
        await backlogItemSubject(ctx, key, itemId);
        const body = ApiDropBacklogItemRequest.parse(req.body ?? {});
        const item = await dropBacklogItemAs(ctx, writer(key, operator), itemId, {
          reason: body.reason,
        }).catch(mapBacklogError('backlog_item_not_found'));
        return { body: toBacklogItem(item) };
      },
      { schema: { params: ItemParams, body: ApiDropBacklogItemRequest } },
    );
  };
}
