import {assertSystemStarter} from './systemStarterIntegrity.js';
import definition from './defaultSystem.json' with { type: 'json' };
import type { SystemFile } from './systemPages.js';
export const DEFAULT_SYSTEM_ID = 'system-default';
export const DEFAULT_SYSTEM_CODE = 'DEFAULT_SYSTEM_READ_ONLY';
export const DEFAULT_SYSTEM_MESSAGE = 'Стандартная система доступна только для чтения. Создайте редактируемую копию.';
export function freezeSystemDefinition<T>(value:T):T {
  if(value && typeof value === 'object' && !Object.isFrozen(value)) {for(const child of Object.values(value)) freezeSystemDefinition(child);Object.freeze(value);}
  return value;
}
const canonical=freezeSystemDefinition(definition);
/** Callers receive their own detached document, never a reference to the canonical template. */
export function defaultSystemDocument():SystemFile {const document=structuredClone(canonical) as unknown as SystemFile;assertSystemStarter(document);return document;}
export function isDefaultSystemIdentity(value:unknown):boolean {return typeof value==='string' && (value===DEFAULT_SYSTEM_ID || value.startsWith('default:'));}
/** Reserve template identities at every write boundary, including imports and nested settings. */
export function assertUserSystemWrite(input:unknown):void {
 const visit=(value:unknown,key=''):boolean=>{
  if(isDefaultSystemIdentity(value) && /^(?:id|parentId|pageId|moduleId|moduleIds|templateId|sourcePageId)$/.test(key))return true;
  if(Array.isArray(value))return value.some(v=>visit(v,key));
  if(value && typeof value==='object')return Object.entries(value).some(([k,v])=>visit(v,k));
  return false;
 };
 if(visit(input))throw Object.assign(new Error(DEFAULT_SYSTEM_MESSAGE),{code:DEFAULT_SYSTEM_CODE,incidentCode:DEFAULT_SYSTEM_CODE,statusCode:403});
}
