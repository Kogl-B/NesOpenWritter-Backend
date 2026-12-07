/** Canonical reference only. Never apply this assertion to user-edited systems. */
export function assertSystemStarter(document: {modules:Array<Record<string,any>>;calculators:Array<{key:string}>}) {
 const traits=document.modules.find(m=>m.id==='default:rpgTraits');
 const codes=['str','dex','end','int','wil','att','cha'];
 const valid=traits?.baseTraitsVersion===1 && codes.every(key=>traits.params?.some((p:any)=>p.key===key&&p.base===1&&p.coefficient===1)&&document.calculators.some(c=>c.key===key))
  && document.modules.find(m=>m.id==='default:health')?.params.some((p:any)=>p.key==='hpregen'&&p.base===0);
 if(!valid)throw Object.assign(new Error('Стандартный шаблон системы неполон'),{code:'SYSTEM_STARTER_INCOMPLETE',statusCode:500,taskId:'tm-0w3gr'});
}
