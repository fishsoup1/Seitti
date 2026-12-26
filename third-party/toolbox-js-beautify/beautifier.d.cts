type Formatter=(input:string,options:{indent_size:number;end_with_newline:boolean;preserve_newlines:boolean})=>string;
declare const value:{js:Formatter;html:Formatter;css:Formatter};
export =value;
