import { requirePermission, requireShopAccess } from '../accounts/permissions.ts';
import type { User } from '../accounts/users.ts';
import type { Catalog } from '../catalog/products.ts';
import type { OrderStore } from '../orders/store.ts';
import type { FileSystem } from '../storage/files.ts';
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../util/errors.ts';

export interface Request {
  user?: User;
  params: Record<string, string>;
}

export interface Response {
  status: number;
  body: unknown;
}

export interface Deps {
  catalog: Catalog;
  store: OrderStore;
  files: FileSystem;
  storageRoot: string;
}

type Handler = (req: Request, deps: Deps) => Response;

function errorStatus(err: unknown): number {
  if (err instanceof UnauthorizedError) return 401;
  if (err instanceof ForbiddenError) return 403;
  if (err instanceof NotFoundError) return 404;
  return 500;
}

function handle(fn: Handler): Handler {
  return (req, deps) => {
    try {
      return fn(req, deps);
    } catch (err) {
      const status = errorStatus(err);
      return { status, body: { error: status === 500 ? 'Internal error' : (err as Error).message } };
    }
  };
}

function param(req: Request, name: string): string {
  return req.params[name] ?? '';
}

export const listOrders = handle((req, deps) => {
  const shopId = param(req, 'shopId');
  const user = requireShopAccess(req.user, shopId);
  requirePermission(user, 'orders:list');
  const orders = deps.store.listOrders(shopId).map((o) => ({ id: o.id, status: o.status, totalCents: o.totalCents }));
  return { status: 200, body: { orders } };
});

export const getOrder = handle((req, deps) => {
  const shopId = param(req, 'shopId');
  const user = requireShopAccess(req.user, shopId);
  requirePermission(user, 'orders:read');
  const order = deps.store.get(param(req, 'orderId'));
  if (!order || order.shopId !== shopId) throw new NotFoundError('No such order');
  return { status: 200, body: { order } };
});

export const refundOrder = handle((req, deps) => {
  const shopId = param(req, 'shopId');
  const user = requireShopAccess(req.user, shopId);
  requirePermission(user, 'orders:refund');
  const order = deps.store.get(param(req, 'orderId'));
  if (!order || order.shopId !== shopId) throw new NotFoundError('No such order');
  deps.store.save({ ...order, status: 'refunded' });
  return { status: 200, body: { id: order.id, status: 'refunded' } };
});

export const getProduct = handle((req, deps) => {
  const user = requireShopAccess(req.user, param(req, 'shopId'));
  requirePermission(user, 'products:read');
  const product = deps.catalog.findBySku(param(req, 'sku'));
  return { status: 200, body: { product: product ?? null } };
});
