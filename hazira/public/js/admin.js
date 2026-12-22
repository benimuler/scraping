'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function cards(obj){return '<div class="grid">'+Object.entries(obj||{}).map(([k,v])=>`<div class="card">${esc(k)}<b>${esc(v)}</b></div>`).join('')+'</div>'}
function table(rows){if(!rows?.length)return '<p>אין נתונים</p>';const ks=Object.keys(rows[0]);
 return '<table><tr>'+ks.map(k=>`<th>${esc(k)}</th>`).join('')+'</tr>'+rows.map(r=>'<tr>'+ks.map(k=>`<td>${esc(r[k])}</td>`).join('')+'</tr>').join('')+'</table>'}
async function load(){
 const token=$('token').value.trim()||sessionStorage.getItem('adminToken')||'';
 sessionStorage.setItem('adminToken',token);$('status').textContent='טוען…';
 const r=await fetch('/api/admin/metrics',{headers:{Authorization:'Bearer '+token}});
 if(!r.ok){$('status').textContent='אין גישה ('+r.status+')';return}
 const d=await r.json();$('status').textContent='עודכן '+new Date(d.generatedAt).toLocaleString('he-IL');
 $('out').innerHTML=['users','activity','games','retention','purchases','economy','referrals','ranked']
  .map(k=>`<h2>${k}</h2>${cards(d[k])}`).join('')
  +'<h2>30 ימים</h2>'+table(d.daily)+'<h2>קטגוריות</h2>'+table(d.categories)+'<h2>מוצרים</h2>'+table(d.products);
}
$('token').value=sessionStorage.getItem('adminToken')||'';
$('load').onclick=load; if($('token').value)load();
