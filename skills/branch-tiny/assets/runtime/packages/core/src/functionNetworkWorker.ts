// Installed only in device-function workers using the native HTTP bridge.
// Browser previews keep standard browser fetch/XHR and their CSP/CORS behavior.
export const functionNetworkWorkerScript = String.raw`
const httpPending=new Map();let httpId=0;
const encode=bytes=>{let s='';for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(s)};
const decode=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
self.fetch=async function(input,init){
  const req=new Request(input,init);
  if(req.credentials==='include')throw new TypeError('Device functions cannot use shared cookies. Supply app-specific authorization explicitly.');
  if(req.signal.aborted)throw new DOMException('Aborted','AbortError');
  let body=null;
  if(req.body){const reader=req.body.getReader(),chunks=[];let size=0;try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>1048576){await reader.cancel();throw new TypeError('Function HTTP body exceeds 1 MiB.')}chunks.push(value)}}finally{reader.releaseLock()}const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length}body=encode(bytes)}
  if(req.signal.aborted)throw new DOMException('Aborted','AbortError');
  const id=String(++httpId);
  const result=await new Promise((resolve,reject)=>{
    const abort=()=>{httpPending.delete(id);self.postMessage({functionHttp:'cancel',id});reject(new DOMException('Aborted','AbortError'))};
    httpPending.set(id,{resolve,reject,cleanup:()=>req.signal.removeEventListener('abort',abort)});
    req.signal.addEventListener('abort',abort,{once:true});
    self.postMessage({functionHttp:'request',request:{id,url:req.url,method:req.method.toUpperCase(),headers:Array.from(req.headers.entries()),body,redirect:req.redirect}});
  });
  const empty=req.method==='HEAD'||[204,205,304].includes(result.status);
  const decorate=response=>{Object.defineProperties(response,{url:{value:result.url},redirected:{value:result.redirected},type:{value:'basic'}});const clone=response.clone.bind(response);response.clone=()=>decorate(clone());return response};
  return decorate(new Response(empty?null:decode(result.body),{status:result.status,statusText:result.statusText,headers:result.headers}));
};
self.addEventListener('message',event=>{const m=event.data;if(m&&m.functionHttp==='response'){const p=httpPending.get(m.id);if(!p)return;httpPending.delete(m.id);p.cleanup();m.error?p.reject(new TypeError(m.error)):p.resolve(m.result)}});
// Async XHR compatibility for bundled API clients. Synchronous requests are unavailable.
self.XMLHttpRequest=class extends EventTarget{
  constructor(){super();this.readyState=0;this.status=0;this.statusText='';this.response=null;this.responseText='';this.responseURL='';this.responseType='';this.timeout=0;this.withCredentials=false;this.upload=new EventTarget();this.headers=new Headers();this.active=false}
  emit(type){const e=new Event(type);this.dispatchEvent(e);if(typeof this['on'+type]==='function')this['on'+type](e)}
  open(method,url,async=true,user,password){if(async===false||user!=null||password!=null)throw new TypeError('Use asynchronous function requests without URL credentials.');this.abort();this.controller=undefined;this.active=false;this.status=0;this.statusText='';this.response=null;this.responseText='';this.responseURL='';this.resultHeaders=undefined;this.method=method;this.url=url;this.headers=new Headers();this.readyState=1;this.emit('readystatechange')}
  setRequestHeader(name,value){if(this.readyState!==1||this.active)throw new DOMException('Invalid state','InvalidStateError');this.headers.append(name,value)}
  getResponseHeader(name){return /^set-cookie2?$/i.test(name)?null:this.resultHeaders?.get(name)||null}
  getAllResponseHeaders(){return this.resultHeaders?Array.from(this.resultHeaders.entries()).map(([k,v])=>k+': '+v+'\r\n').join(''):''}
  overrideMimeType(){throw new TypeError('overrideMimeType is unavailable for device functions.')}
  send(body=null){
    if(this.readyState!==1||this.active)throw new DOMException('Invalid state','InvalidStateError');
    this.active=true;this.controller=new AbortController();const controller=this.controller;
    let timedOut=false;const timer=this.timeout>0?setTimeout(()=>{timedOut=true;controller.abort()},this.timeout):null;
    this.emit('loadstart');
    self.fetch(this.url,{method:this.method,headers:this.headers,body,signal:controller.signal,credentials:this.withCredentials?'include':'omit'}).then(async response=>{
      if(controller!==this.controller||controller.signal.aborted)return;
      this.status=response.status;this.statusText=response.statusText;this.responseURL=response.url;this.resultHeaders=response.headers;this.readyState=2;this.emit('readystatechange');
      this.readyState=3;this.emit('readystatechange');
      if(this.responseType==='arraybuffer')this.response=await response.arrayBuffer();
      else if(this.responseType==='blob')this.response=await response.blob();
      else{this.responseText=await response.text();this.response=this.responseType==='json'?(()=>{try{return JSON.parse(this.responseText)}catch{return null}})():this.responseText}
      if(controller!==this.controller||controller.signal.aborted)return;
      this.readyState=4;this.emit('readystatechange');this.emit('load');
    }).catch(error=>{if(controller!==this.controller)return;this.status=0;this.readyState=4;this.emit('readystatechange');this.emit(timedOut?'timeout':error.name==='AbortError'?'abort':'error')}).finally(()=>{if(timer)clearTimeout(timer);if(controller===this.controller){this.active=false;this.emit('loadend')}});
  }
  abort(){this.controller?.abort();if(!this.active)this.readyState=0}
};
for(const [key,value] of Object.entries({UNSENT:0,OPENED:1,HEADERS_RECEIVED:2,LOADING:3,DONE:4})){self.XMLHttpRequest[key]=value;self.XMLHttpRequest.prototype[key]=value}
`;
