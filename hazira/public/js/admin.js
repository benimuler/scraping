'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function cards(obj){return '<div class="grid">'+Object.entries(obj||{}).map(([k,v])=>`<div class="card">${esc(k)}<b>${esc(v)}</b></div>`).join('')+'</div>'}
function table(rows){if(!rows?.length)return '<p>אין נתונים</p>';const ks=Object.keys(rows[0]);
 return '<table><tr>'+ks.map(k=>`<th>${esc(k)}</th>`).join('')+'</tr>'+rows.map(r=>'<tr>'+ks.map(k=>`<td>${esc(r[k])}</td>`).join('')+'</tr>').join('')+'</table>'}
async function load(credential){
 $('status').textContent='טוען…';
 const r=await fetch('/api/admin/metrics',{headers:{Authorization:'Bearer '+credential}});
 if(!r.ok){$('status').textContent=r.status===403?'החשבון הזה לא מורשה למטריקות':'אין גישה ('+r.status+')';return}
 const d=await r.json();$('status').textContent='עודכן '+new Date(d.generatedAt).toLocaleString('he-IL');
 $('out').innerHTML=['users','activity','games','retention','purchases','economy','referrals','ranked']
  .map(k=>`<h2>${k}</h2>${cards(d[k])}`).join('')
  +'<h2>30 ימים</h2>'+table(d.daily)+'<h2>קטגוריות</h2>'+table(d.categories)+'<h2>מוצרים</h2>'+table(d.products);
}
(async()=>{
 try{
  const st=await (await fetch('/api/auth/status')).json();
  if(!st.googleClientId){$('status').textContent='כניסת Google לא זמינה';return}
  await new Promise((resolve,reject)=>{const sc=document.createElement('script');
   sc.src='https://accounts.google.com/gsi/client';sc.onload=resolve;sc.onerror=reject;document.head.appendChild(sc)});
  window.google.accounts.id.initialize({client_id:st.googleClientId,auto_select:true,
   callback:resp=>load(resp.credential)});
  window.google.accounts.id.renderButton($('g-btn'),{theme:'outline',size:'large',text:'continue_with',locale:'he',width:280});
  window.google.accounts.id.prompt();
  $('status').textContent='התחבר עם Google כדי לראות מטריקות';
 }catch{$('status').textContent='טעינת כניסת Google נכשלה'}
})();
