import sharp from 'sharp';
import { assertArchiveStorage } from '../lib/archiveStorageQuota.js';
import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { accessForPage, emptyAccess } from '../lib/photoAccess.js';
import { prisma } from '../lib/prisma.js';
import { readOwnedImage, putPublicObject, removePublicObject } from '../lib/r2.js';
import { env } from '../lib/env.js';
import { enqueuePersonalPhoto } from '../lib/ai/jobs.js';
import { ensureImageProvider } from '../lib/ai/meter.js';
import { DEFAULT_OPENAI_IMAGE_MODEL, MIN_IMAGE_BALANCE_CENTS, OPENAI_IMAGE_MODELS, OPENAI_IMAGE_MODEL_TITLES, isOpenAIImageModel, publicGeneration, readGeneration } from '../lib/ai/openaiImage.js';
import { photoSessionId, studioRequest, validateStudioReference, validateStudioGeneration } from '../lib/ai/photoStudio.js';

export const photoStudioRoutes: FastifyPluginAsync = async app => {
  app.addContentTypeParser(['image/png','image/jpeg','image/webp','image/gif'],{parseAs:'buffer',bodyLimit:24*1024*1024},(_req,body,done)=>done(null,body));
  app.post('/api/photo-studio/upload',{bodyLimit:24*1024*1024,config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(req,reply)=>{
    app.requireAuth(req);
    if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.status(400).send({error:'Выберите файл изображения'});
    let format:string;
    try {
      const metadata=await sharp(req.body,{limitInputPixels:40000000}).metadata();
      format=metadata.format??'';
      if (!['png','jpeg','webp','gif'].includes(format)) throw Error('format');
    } catch { return reply.status(400).send({error:'Файл не является подходящим изображением PNG, JPG, WebP или GIF'}); }
    const stored=await putPublicObject({userId:req.user!.id,projectId:null,kind:'other',filename:`photo.${format}`,contentType:`image/${format}`,body:req.body});
    try {
      const sizeBytes=req.body.length;
      await prisma.$transaction(async tx=>{
        await tx.$queryRaw`SELECT id FROM users WHERE id=${req.user!.id} FOR UPDATE`;
        await assertArchiveStorage(tx,req.user!.id,sizeBytes);
        await tx.storedFile.create({data:{userId:req.user!.id,projectId:null,key:stored.key,kind:'other',sizeBytes}});
      });
    } catch(error) { await removePublicObject(stored.key); throw error; }
    return reply.status(201).send({href:stored.publicUrl});
  });
  app.get('/api/photo-studio/options', async req => {
    app.requireAuth(req);
    const provider = await ensureImageProvider();
    const mode = isOpenAIImageModel(provider.model) ? provider.model : DEFAULT_OPENAI_IMAGE_MODEL;
    return { enabled: provider.enabled && !!provider.keyCipher, defaultMode: mode, minBalanceCents: MIN_IMAGE_BALANCE_CENTS,
      modes: OPENAI_IMAGE_MODELS.map(id => ({ id, title: OPENAI_IMAGE_MODEL_TITLES[id] })), generation: publicGeneration(readGeneration(provider.generation, mode)) };
  });
  app.get('/api/photo-studio/sessions', async req => {
    app.requireAuth(req);
    const { before } = z.object({ before: z.string().datetime().optional() }).parse(req.query);
    // Projected JSON avoids transferring/storing reference image blobs in list responses.
    return prisma.$queryRaw`SELECT * FROM (SELECT DISTINCT ON (request->>'sessionId') request->>'sessionId' AS id,
      left(request->>'prompt',80) AS title, "createdAt" AS "updatedAt"
      FROM ai_jobs WHERE "userId"=${req.user!.id} AND kind='image' AND request->>'galleryArea'='personal'
      ORDER BY request->>'sessionId', "createdAt" DESC) AS chats
      WHERE (${before ?? null}::timestamptz IS NULL OR "updatedAt" < ${before ?? null}::timestamptz)
      ORDER BY "updatedAt" DESC LIMIT 100`;
  });
  app.get('/api/photo-studio/sessions/:sessionId/jobs', async req => {
    app.requireAuth(req);
    const { sessionId } = z.object({ sessionId: photoSessionId }).parse(req.params);
    const { before } = z.object({ before: z.string().datetime().optional() }).parse(req.query);
    const rows = await prisma.$queryRaw<Array<Record<string, unknown>>>`SELECT id,status,result,error,"createdAt",request->>'prompt' AS prompt,
      request->>'mode' AS mode, request->'generation' AS generation, (request ? 'reference') AS "hasReference"
      FROM ai_jobs WHERE "userId"=${req.user!.id} AND kind='image' AND request->>'galleryArea'='personal' AND request->>'sessionId'=${sessionId}
      AND (${before ?? null}::timestamptz IS NULL OR "createdAt" < ${before ?? null}::timestamptz)
      ORDER BY "createdAt" DESC,id DESC LIMIT 31`;
    const page = rows.slice(0,30).reverse();
    const hrefs = page.map(row => (row.result as { href?: string } | null)?.href).filter((href): href is string => !!href);
    const [accesses,titles] = await Promise.all([accessForPage(req.user!.id,hrefs), prisma.photoShare.findMany({where:{userId:req.user!.id,href:{in:hrefs}},select:{href:true,title:true}})]);
    const titleByHref=new Map(titles.map(row=>[row.href,row.title]));
    return { jobs: page.map(row => ({ ...row, title: titleByHref.get((row.result as { href?: string } | null)?.href ?? '') ?? row.prompt, access: accesses.get((row.result as { href?: string } | null)?.href ?? '') ?? emptyAccess() })), hasMore: rows.length > 30 };
  });
  app.get('/api/photo-studio/jobs/:id/download', async (req,reply) => {
    app.requireAuth(req);
    const { id } = z.object({ id: z.string().min(1).max(80) }).parse(req.params);
    const job=await prisma.aiJob.findFirst({where:{id,userId:req.user!.id,kind:'image',status:'done',request:{path:['galleryArea'],equals:'personal'}},select:{result:true}});
    const href=(job?.result as {href?:string}|null)?.href;
    if (!href) return reply.status(404).send({error:'Фото не найдено'});
    validateStudioReference(href,req.user!.id,env.R2_PUBLIC_BASE_URL??'');
    const prefix=new URL(env.R2_PUBLIC_BASE_URL!).pathname.replace(/\/$/,'')+'/';
    const key=decodeURIComponent(new URL(href).pathname).slice(prefix.length);
    const image=await readOwnedImage(req.user!.id,key);
    const extension=image.contentType.split('/')[1];
    return reply.type(image.contentType).header('Content-Disposition',`attachment; filename="OpenWritter-photo.${extension}"`).header('Cache-Control','private, no-store').send(image.bytes);
  });
  app.post('/api/photo-studio/sessions/:sessionId/jobs', { bodyLimit: 1_600_000, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req,reply) => {
    app.requireAuth(req);
    const { sessionId } = z.object({ sessionId: photoSessionId }).parse(req.params);
    const input = studioRequest.parse(req.body);
    validateStudioReference(input.reference, req.user!.id, env.R2_PUBLIC_BASE_URL ?? '');
    const provider = await ensureImageProvider();
    const mode = input.mode ?? (isOpenAIImageModel(provider.model) ? provider.model : DEFAULT_OPENAI_IMAGE_MODEL);
    const generation = validateStudioGeneration(mode,input.generation);
    const request = { ...input, mode, ...(generation ? { generation } : {}), sessionId, galleryArea: 'personal', deliver: { type: 'file',kind: 'other' } };
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const id = await enqueuePersonalPhoto(req.user!.id,request,fingerprint);
    return reply.status(202).send({ id });
  });
};
