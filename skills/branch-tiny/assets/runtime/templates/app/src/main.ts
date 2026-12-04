import './style.css';
type Item = { id:string; title:string; done:boolean };
type Data = { items?:Item[] };
// pending counts changes that are already shown but not saved yet.
let current: { data:Data; revision:string; pending?:number } | undefined;
const status=document.querySelector<HTMLParagraphElement>('#status')!;
const input=document.querySelector<HTMLInputElement>('#title')!;
const add=document.querySelector<HTMLButtonElement>('#add')!;
const recover=document.querySelector<HTMLButtonElement>('#recover')!;
recover.hidden=true;
function render(){
  add.disabled=!current;
  if(current)status.textContent=current.pending?'Saving…':'Up to date · changes save automatically';
  const list=document.querySelector('#items')!;list.replaceChildren();
  for(const item of current?.data.items??[]){
    const row=document.createElement('li'),button=document.createElement('button');
    button.className=item.done?'check done':'check';button.textContent=item.done?'✓':'○';
    button.setAttribute('aria-label',`Mark ${item.title} ${item.done?'incomplete':'complete'}`);
    const done=!item.done;
    button.onclick=()=>save(data=>({...data,items:(data.items??[]).map(i=>i.id===item.id?{...i,done}:i)}));
    const title=document.createElement('span');title.textContent=item.title;if(item.done)title.className='completed';
    row.append(button,title);list.append(row);
  }
  if(!current?.data.items?.length){const empty=document.createElement('li');empty.className='empty';empty.textContent='A blank page, full of possibilities.';list.append(empty)}
}
// The change is shown at once and Branch saves it in the background, so controls
// are never disabled while saving. If a save fails, Branch tells the user and
// subscribe() delivers the last saved state again.
async function save(change:(data:Data)=>Data){
  if(!current)return;
  try{current=await window.app.state.update(change);render()}
  catch(error){status.textContent=(error as {message?:string})?.message??'Could not apply this change.'}
}
document.querySelector('#form')!.addEventListener('submit',event=>{
  event.preventDefault();const title=input.value.trim();if(!title||!current)return;
  const item={id:`${Date.now()}-${Math.random().toString(36).slice(2)}`,title,done:false};
  input.value='';
  void save(data=>({...data,items:[...(data.items??[]),item]}));
});
window.app.state.subscribe(state=>{current=state;render()});
render();
window.app.state.read().then(state=>{current=state;render()}).catch(error=>{status.textContent=error.message});
