import {invoke} from "@tauri-apps/api/core";

// This is a whitelist, not a generic IPC proxy. Unknown operations never reach Rust.
type IR = Record<string,unknown>;
type Command = "init"|"dirty"|"open"|"save"|"check"|"preview"|"live"|"cancel"|
               "sample"|"import"|"exportIR"|"export"|"generate"|"savePickSample";
interface Payload { ir?:IR; key?:string; rev?:string; sample?:string; value?:boolean; kind?:"jsonl"|"json"|"csv" }
let ticket=0;
export async function callHost(action:Command,data:Payload={}):Promise<unknown>{
  if(new TextEncoder().encode(JSON.stringify(data)).length>4194304)throw Error("输入内容过大");
  const {ir,key,rev,sample,value,kind}=data;
  switch(action){
    case "init": return invoke("studio_init");
    case "dirty": return invoke("studio_changed",{value});
    case "open": return invoke("studio_open",{key});
    case "save": return invoke("studio_save",{ir,key,rev});
    case "check": return invoke("studio_validate",{ir});
    case "preview": case "live": return invoke("studio_run",{ir,sample,ticket:++ticket,live:action==="live"});
    case "cancel": return invoke("studio_stop",{ticket});
    case "sample": return invoke("sample_file");
    case "import": return invoke("studio_import");
    case "exportIR": return invoke("export_rules",{ir});
    case "savePickSample": return invoke("export_pick_sample",{ir,sample});
    case "export": return invoke("export_rows",{kind,ticket});
    case "generate": return invoke("generate_project",{ir,sample});
    default: throw Error("工作流操作未定义");
  }
}
export const finishTest=(data:Record<string,unknown>)=>invoke<void>("finish_test",{data});
