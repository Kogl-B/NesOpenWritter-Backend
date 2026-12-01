export interface SystemPage {id:string;name:string;moduleIds:string[]}
export interface FileCalculator {key:string;name:string;kind:string;unit:string|null}
export interface SystemFile {format:'openwritter.systems';version:1;pages:SystemPage[];modules:Record<string,any>[];calculators:FileCalculator[]}
export const DEFAULT_SYSTEM_PAGE='system-main';
export const MAX_SYSTEM_FILE_BYTES=1024*1024;
export function normalizeSystemPages(value:unknown,rootIds:string[]):SystemPage[]{
 const pages:SystemPage[]=[],ids=new Set<string>(),assigned=new Set<string>(),roots=new Set(rootIds);
 if(Array.isArray(value))for(const raw of value){if(!raw||typeof raw!=='object')continue;const r=raw as Record<string,unknown>;if(typeof r.id!=='string'||!r.id||ids.has(r.id)||typeof r.name!=='string'||!r.name.trim())continue;ids.add(r.id);const moduleIds=Array.isArray(r.moduleIds)?r.moduleIds.filter((id):id is string=>typeof id==='string'&&roots.has(id)&&!assigned.has(id)&&!!assigned.add(id)):[];pages.push({id:r.id,name:r.name.trim().slice(0,80),moduleIds});}
 if(!pages.length)pages.push({id:DEFAULT_SYSTEM_PAGE,name:'Основная система',moduleIds:[]});
 pages[0]!.moduleIds.push(...rootIds.filter(id=>!assigned.has(id)));
 return pages;
}
export function attachNewModules(pages:SystemPage[],oldRoots:string[],newRoots:string[],pageId:string){
 const old=new Set(oldRoots),fresh=newRoots.filter(id=>!old.has(id));
 return normalizeSystemPages(pages.map(p=>({...p,moduleIds:[...p.moduleIds.filter(id=>!fresh.includes(id)),...(p.id===pageId?fresh:[])]})),newRoots);
}
export function modulePageIds(modules:Array<{id:string;parentId?:string|null}>,rootIds:string[]){const selected=new Set(rootIds);let added=true;while(added){added=false;for(const mod of modules)if(mod.parentId&&selected.has(mod.parentId)&&!selected.has(mod.id)){selected.add(mod.id);added=true;}}return selected;}
export function readSystemFile(input:unknown):SystemFile{
 const error=(message:string):never=>{throw new Error('Файл системы: '+message)};
 if(!input||typeof input!=='object'||Array.isArray(input))return error('ожидается документ JSON');const d=input as Record<string,any>;
 if(d.format!=='openwritter.systems'||d.version!==1)return error('неподдерживаемый формат или версия');
 if(!Array.isArray(d.modules)||d.modules.length>500||!Array.isArray(d.calculators)||d.calculators.length>2000||!Array.isArray(d.pages)||d.pages.length>100||!d.pages.length)return error('неверный состав документа');
 const codes=new Set<string>();const calculators:FileCalculator[]=d.calculators.map((r:any)=>{if(!r||typeof r.key!=='string'||!/^([\p{L}\p{N}_]){1,16}$/u.test(r.key)||codes.has(r.key)||r.key!==r.key.toLocaleLowerCase('ru-RU'))return error('неверный или повторяющийся код параметра');if(typeof r.name!=='string'||!r.name.trim()||r.name.length>80||!['money','meter','item'].includes(r.kind)||r.unit!==null&&r.unit!==undefined&&(typeof r.unit!=='string'||r.unit.length>16))return error('неверное описание параметра');codes.add(r.key);return{key:r.key,name:r.name,kind:r.kind,unit:r.unit??null}});
 const moduleIds=new Set<string>();let paramCount=0;
 const formula=(f:any,depth=0):boolean=>{if(!f||typeof f!=='object'||depth>24)return false;if(f.type==='constant')return typeof f.value==='number'&&Number.isFinite(f.value);if(f.type==='variable')return['base','points','coefficient'].includes(f.name);if(f.type==='parameter'||f.type==='coefficient')return codes.has(f.key);if(f.type==='operation')return['+','-','*','/','^','%'].includes(f.operator)&&formula(f.left,depth+1)&&formula(f.right,depth+1);if(f.type==='function'){const arity=['min','max'].includes(f.name)?2:['sqrt','abs','round','floor','ceil'].includes(f.name)?1:0;return!!arity&&Array.isArray(f.args)&&f.args.length===arity&&f.args.every((v:any)=>formula(v,depth+1));}return false;};
 const modules=d.modules.map((r:any)=>{if(!r||typeof r.id!=='string'||!r.id||r.id.length>160||moduleIds.has(r.id)||!Array.isArray(r.params))return error('неверный или повторяющийся модуль');moduleIds.add(r.id);paramCount+=r.params.length;if(paramCount>5000)return error('слишком много параметров');for(const p of r.params){if(!p||!codes.has(p.key)||typeof p.base!=='number'||!Number.isFinite(p.base)||p.formula!==undefined&&!formula(p.formula))return error('неверный параметр или формула');for(const field of ['max','coefficient','height'])if(p[field]!==undefined&&(typeof p[field]!=='number'||!Number.isFinite(p[field])))return error('неверное числовое значение');}return structuredClone(r) as Record<string,any>;});
 for(const mod of modules){if(mod.parentId&&!moduleIds.has(mod.parentId))return error('не найден родитель подмодуля');const visited=new Set([mod.id]);let parent=mod.parentId;while(parent){if(visited.has(parent))return error('замкнутая вложенность модулей');visited.add(parent);parent=modules.find((m:Record<string,any>)=>m.id===parent)?.parentId;}}
 const used=new Set(modules.flatMap((m:Record<string,any>)=>m.params.map((p:any)=>p.key)));if(calculators.some(c=>!used.has(c.key)))return error('параметр не принадлежит модулю');
 const roots=modules.filter((m:Record<string,any>)=>!m.parentId).map((m:Record<string,any>)=>m.id);const pageIds=new Set(),names=new Set();
 for(const p of d.pages){if(!p||typeof p.id!=='string'||!p.id||p.id.length>100||pageIds.has(p.id)||typeof p.name!=='string'||!p.name.trim()||p.name.length>80||names.has(p.name.trim().toLocaleLowerCase('ru-RU'))||!Array.isArray(p.moduleIds)||p.moduleIds.some((id:unknown)=>typeof id!=='string'||!roots.includes(id)))return error('неверная страница системы');pageIds.add(p.id);names.add(p.name.trim().toLocaleLowerCase('ru-RU'));}
 const assigned=d.pages.flatMap((p:SystemPage)=>p.moduleIds);if(new Set(assigned).size!==assigned.length||assigned.length!==roots.length)return error('каждый основной модуль должен принадлежать одной странице');
 return{format:'openwritter.systems',version:1,pages:normalizeSystemPages(d.pages,roots),modules,calculators};
}

/** Portable definitions use stored data; display fallbacks must not change saved units. */
export function systemFileParameter(key:string,stored:FileCalculator|undefined,fallback:Omit<FileCalculator,'key'>):FileCalculator{return{key,name:stored?.name??fallback.name,kind:stored?.kind??fallback.kind,unit:stored?stored.unit:fallback.unit??null}}
