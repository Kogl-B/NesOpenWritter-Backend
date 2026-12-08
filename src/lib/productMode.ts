import type { FastifyInstance } from 'fastify';
import { isPublicSiteApi, isCabinetReferenceApi, sitePath } from './publicSitePolicy.js';
export const PUBLIC_SITE_ENABLED=process.env.PUBLIC_SITE_ENABLED==='true';
export function installProductMode(app:FastifyInstance,publicEnabled=PUBLIC_SITE_ENABLED){
 if(publicEnabled)return;
 app.addHook('onRequest',async(req,reply)=>{
  if(isPublicSiteApi(req.url))return reply.code(503).header('Retry-After','3600').header('Cache-Control','no-store').send({code:'PUBLIC_SITE_DISABLED',error:'Публичные разделы временно отключены. Доступны личный кабинет и проекты.'});
 });
 app.addHook('preHandler',async(req)=>{if(isCabinetReferenceApi(req.url)||sitePath(req.url).startsWith('/api/photos/'))app.requireAuth(req);});
}
