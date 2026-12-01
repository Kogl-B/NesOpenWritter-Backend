export interface JournalFailure {code:'SYSTEM_JOURNAL_WRITE_FAILED';severity:'critical';projectId:string;characterId?:string;requestId:string;route:string;error:unknown}
export async function guardSystemJournal(write:()=>Promise<void>,scope:Omit<JournalFailure,'code'|'severity'|'error'>,report:(failure:JournalFailure)=>void){
 try{await write();return true}catch(error){report({code:'SYSTEM_JOURNAL_WRITE_FAILED',severity:'critical',...scope,error});return false}
}
