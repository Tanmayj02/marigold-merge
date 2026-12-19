// Minimal admin/status view. The API key is entered in the page and sent as a header, never in the URL.
export const ADMIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Marigold merge status</title>
<style>body{font:14px/1.45 system-ui,sans-serif;margin:24px;max-width:1000px;color:#1b1f24;background:#fff}
input,button{font:inherit;padding:6px 10px}table{border-collapse:collapse;margin:8px 0 20px}td,th{border:1px solid #d0d7de;padding:4px 8px;text-align:left}
h2{margin-top:28px;font-size:16px}.muted{color:#57606a}pre{background:#f6f8fa;padding:10px;overflow:auto}</style></head>
<body><h1>Ingest &amp; merge status</h1><p class="muted">Counts only, no member data. Synthetic data.</p>
<form id="f"><input id="k" type="password" placeholder="API key" autocomplete="off" size="30"> <button>Load</button>
<button type="button" id="ing">Re-ingest bundled files</button></form><div id="out"></div>
<script>
const $=s=>document.querySelector(s);let key='';
const tbl=(rows)=>{if(!rows||!rows.length)return '<p class="muted">none</p>';const ks=Object.keys(rows[0]);
return '<table><tr>'+ks.map(k=>'<th>'+k+'</th>').join('')+'</tr>'+rows.map(r=>'<tr>'+ks.map(k=>'<td>'+(r[k]??'')+'</td>').join('')+'</tr>').join('')+'</table>'};
async function load(){const r=await fetch('/v1/admin/status',{headers:{authorization:'Bearer '+key}});
if(!r.ok){$('#out').textContent='Error '+r.status;return}const s=await r.json();
$('#out').innerHTML='<h2>Tenant: '+s.tenant+'</h2><h2>Counts</h2>'+tbl([s.counts])+'<h2>Golden records by status</h2>'+tbl(s.golden_by_status)
+'<h2>Review queue</h2>'+tbl(s.review_queue)+'<h2>Recent ingest runs</h2>'+tbl(s.recent_runs)+'<h2>Recent rejected rows</h2>'+tbl(s.recent_rejected_rows)}
$('#f').onsubmit=e=>{e.preventDefault();key=$('#k').value;load()};
$('#ing').onclick=async()=>{key=$('#k').value;await fetch('/v1/ingest/bundled',{method:'POST',headers:{authorization:'Bearer '+key}});load()};
</script></body></html>`;
