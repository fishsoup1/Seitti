/** Local wall-clock time for a single ordinary sample evaluation, without a fixed test date. */
export function sampleLocalTime(now:Date){const pad=(n:number)=>String(n).padStart(2,'0');return now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate())+' '+pad(now.getHours())+':'+pad(now.getMinutes())+':'+pad(now.getSeconds())}
