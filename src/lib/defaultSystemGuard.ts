import type {FastifyInstance} from 'fastify';
import {assertUserSystemWrite,defaultSystemDocument,DEFAULT_SYSTEM_CODE} from './defaultSystemPolicy.js';
import {prisma} from './prisma.js';
import {captureError} from './sentry.js';
/** The canonical reference has a GET route only; it is never stored in project settings. */
export function installDefaultSystemGuard(app:FastifyInstance) {
 const sent=new Map<string,number>();
 app.addHook('preHandler',async req=>{if(!['GET','HEAD','OPTIONS'].includes(req.method)){assertUserSystemWrite(req.params);assertUserSystemWrite(req.body);}});
 app.addHook('onError',async(req,_reply,error)=>{
  if(![DEFAULT_SYSTEM_CODE,'SYSTEM_STARTER_INCOMPLETE'].includes((error as Error & {code?:string}).code??''))return;
  const scope={code:(error as any).code,severity:'critical',projectId:(req.params as any)?.projectId,requestId:req.id,route:req.routeOptions.url,taskId:(error as any).code==='SYSTEM_STARTER_INCOMPLETE'?'tm-0w3gr':'tm-f08sl'};
  req.log.error(scope,'Blocked write to the immutable default system');captureError(error,scope);
  if(!req.user)return;
  const key=req.user.id+':'+scope.projectId,now=Date.now();if(now-(sent.get(key)??0)<20_000)return;
  if(sent.size>1000)sent.clear();sent.set(key,now);
  try {await prisma.appErrorReport.create({data:{userId:req.user.id,page:req.url.slice(0,300),message:JSON.stringify(scope)}});}
  catch(err){sent.delete(key);req.log.fatal({...scope,err},'DEFAULT_SYSTEM_REPORT_FAILED');captureError(err,{...scope,code:'DEFAULT_SYSTEM_REPORT_FAILED'});}
 });
 app.get<{Params:{projectId:string}}>('/api/projects/:projectId/system-workbench/default',async req=>{
  app.requireAuth(req);const {getProjectAccess}=await import('./access.js');if(!await getProjectAccess(req.params.projectId,req.user!.id))throw Object.assign(new Error('Проект не найден'),{statusCode:404});
  return {document:defaultSystemDocument(),readOnly:true,version:1};
 });
}
