import type {FastifyPluginAsync} from 'fastify';
import {z} from 'zod';
import {prisma} from '../lib/prisma.js';
import {getProjectAccess} from '../lib/access.js';
import {settingsRecord,universeProjectId} from '../lib/universe.js';
import {lockProjectSettings} from '../lib/projectSettings.js';
import {enqueueIllustrationBatch} from '../lib/ai/jobs.js';
import {AiHttpError} from '../lib/ai/aiError.js';
import {illustrationRequest,illustrationPrompt,documentText} from '../lib/chapterTools.js';

const starting=new Map<string,Promise<unknown>>();
export const chapterToolsRoutes:FastifyPluginAsync=async app=>{
 app.addHook('onRequest',async req=>{app.requireAuth(req)});
 type CP={projectId:string;chapterId:string};
 async function context(p:CP){
  const unit=await prisma.chapter.findFirst({where:{id:p.chapterId,projectId:p.projectId}});if(!unit)return null;
  const root=unit.parentId?await prisma.chapter.findFirst({where:{id:unit.parentId,projectId:p.projectId}}):unit;if(!root)return null;
  const [book,children]=await Promise.all([prisma.project.findUnique({where:{id:p.projectId},select:{name:true,description:true,settings:true,owner:{select:{name:true}}}}),prisma.chapter.findMany({where:{projectId:p.projectId,parentId:root.id},orderBy:[{orderIndex:'asc'},{createdAt:'asc'}]})]);
  if(!book)return null;const settings=settingsRecord(book.settings);const text=[documentText(root.content),...children.map(c=>`${c.title}\n${documentText(c.content)}`)].join('\n\n').trim();
  return {chapterId:root.id,chapter:root.title,text,book:[book.name,`Автор: ${book.owner.name}`,book.description,JSON.stringify(settings.catalog??{})].filter(Boolean).join('\n')};
 }
 const path='/api/projects/:projectId/chapters/:chapterId/illustrations';
 app.get<{Params:CP}>(path,async(req,reply)=>{
  if(!await getProjectAccess(req.params.projectId,req.user!.id))return reply.code(404).send({error:'Книга не найдена'});
  const data=await context(req.params);if(!data)return reply.code(404).send({error:'Глава не найдена'});
  const jobs=await prisma.aiJob.findMany({where:{userId:req.user!.id,projectId:req.params.projectId,kind:'image',request:{path:['illustrationChapterId'],equals:data.chapterId}},orderBy:{createdAt:'desc'},take:60,select:{id:true,status:true,result:true,error:true,createdAt:true}});
  return {...data,jobs};
 });
 app.post<{Params:CP}>(path,async(req,reply)=>{
  const role=await getProjectAccess(req.params.projectId,req.user!.id);if(!role||role==='viewer')return reply.code(404).send({error:'Нет права создавать иллюстрации'});
  const input=illustrationRequest.parse(req.body),data=await context(req.params);if(!data)return reply.code(404).send({error:'Глава не найдена'});
  const key=`${req.user!.id}:${input.batchId}`;
  const start=async()=>{
   const old=await prisma.aiJob.findMany({where:{userId:req.user!.id,projectId:req.params.projectId,request:{path:['illustrationBatchId'],equals:input.batchId}},select:{id:true,request:true}});
   if(old.length)return {jobs:old.map(j=>({id:j.id}))};
   if(!data.text.trim())throw new AiHttpError(400,'В главе пока нет текста для иллюстраций');
   if(data.text.length>140000)throw new AiHttpError(400,'Глава слишком длинная для одной генерации: предел 140 000 символов.');
   const prompts=Array.from({length:input.count},(_,i)=>illustrationPrompt({...data,prompt:input.prompt,index:i+1,count:input.count}));
   const jobs=await enqueueIllustrationBatch({userId:req.user!.id,projectId:req.params.projectId,batchId:input.batchId,requests:prompts.map((prompt,i)=>({prompt,galleryArea:'manuscript',illustrationChapterId:data.chapterId,illustrationBatchId:input.batchId,illustrationIndex:i+1,illustrationCount:input.count,deliver:{type:'file',kind:'other'}}))});
   return {jobs};
  };
  if(!starting.has(key))starting.set(key,start().finally(()=>starting.delete(key)));
  return reply.code(202).send(await starting.get(key));
 });
 type HP={projectId:string;scope:string};
 const historyPath='/api/projects/:projectId/short-history/:scope';
 async function target(p:HP){return p.scope==='universe'?await universeProjectId(p.projectId):p.projectId}
 app.get<{Params:HP}>(historyPath,async(req,reply)=>{
  if(!['universe','book'].includes(req.params.scope))return reply.code(400).send({error:'Неверная область'});
  if(!await getProjectAccess(req.params.projectId,req.user!.id))return reply.code(404).send({error:'Проект не найден'});
  const row=await prisma.project.findUnique({where:{id:await target(req.params)},select:{settings:true}});return {text:settingsRecord(row?.settings)[`shortHistory_${req.params.scope}`]??''};
 });
 app.put<{Params:HP}>(historyPath,async(req,reply)=>{
  if(!['universe','book'].includes(req.params.scope))return reply.code(400).send({error:'Неверная область'});
  const role=await getProjectAccess(req.params.projectId,req.user!.id);if(!role||role==='viewer')return reply.code(403).send({error:'Нет права редактировать'});
  const input=z.object({text:z.string().max(100000),previous:z.string().max(100000)}).parse(req.body),field=`shortHistory_${req.params.scope}`;
  try{await lockProjectSettings(await target(req.params),req.user!.id,s=>{if((s[field]??'')!==input.previous)throw Object.assign(Error('История изменена в другом окне. Скопируйте свой текст и обновите страницу.'),{statusCode:409});return {...s,[field]:input.text}})}catch(e){if((e as {statusCode?:number}).statusCode===409)return reply.code(409).send({error:(e as Error).message});throw e}return {text:input.text};
 });
};
