import {staticLocator} from './ordinary-static-locator'
import {pickedPagerCSS,pickedPagerXPath} from './ordinary-picked-pager-xpath'
// Declared pager notation maps only to an already permitted class-token selector.
// No evaluation of the expression or change in the native publisher authorization.
export function ordinaryPagerLocator(kind:unknown,value:unknown,declared:boolean):string|null {
 if(declared) {
  if(kind==='xpath') { const fixed=pickedPagerCSS(value); if(fixed)return fixed }
  if(kind==='css'&&pickedPagerXPath(value))return value as string
 }
 return staticLocator(kind,value,'page',true)
}
