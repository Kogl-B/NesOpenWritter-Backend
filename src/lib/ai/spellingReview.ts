export function checkedSpellingReview(raw:string,source:string):string {
 const start=raw.indexOf('{'),end=raw.lastIndexOf('}');let data:any;
 try{data=JSON.parse(raw.slice(start,end+1))}catch{throw Error('ИИ вернул неверный формат проверки орфографии')}
 if(!Array.isArray(data?.issues)||data.issues.length>30||data.issues.some((i:any)=>!i||!['spelling','typo','punctuation','repeat'].includes(i.kind)||typeof i.quote!=='string'||i.quote.length<2||i.quote.length>80||!source.includes(i.quote)||typeof i.note!=='string'||!i.note.trim()||i.note.length>200||typeof i.fix!=='string'||i.fix.length>80))throw Error('Замечания ИИ не подтверждены текстом главы');
 return JSON.stringify({issues:data.issues});
}
