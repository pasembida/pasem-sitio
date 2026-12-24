import { getStore } from '@netlify/blobs';
import crypto from 'node:crypto';
import BASE_PADRON from './lib/beneficiarios.json';
function makeStore(name){ const siteID=process.env.NETLIFY_SITE_ID||process.env.SITE_ID; const token=process.env.NETLIFY_API_TOKEN||process.env.NETLIFY_AUTH_TOKEN; if(siteID&&token) return getStore({name,siteID,token}); return getStore(name); }
const SECRET = process.env.SESSION_SECRET || 'pasem-secret-cambiar';
function b64url(buf){ return Buffer.from(buf).toString('base64').replace(/=+$/,'').replace(/\+/g,'-').replace(/\//g,'_'); }
function verify(token){ if(!token) return null; const parts=token.split('.'); if(parts.length!==3) return null; const data=parts[0]+'.'+parts[1]; const sig=b64url(crypto.createHmac('sha256',SECRET).update(data).digest()); if(sig!==parts[2]) return null; let p; try{ p=JSON.parse(Buffer.from(parts[1].replace(/-/g,'+').replace(/_/g,'/'),'base64').toString()); }catch(e){ return null; } if(p.exp&&Math.floor(Date.now()/1000)>p.exp) return null; return p; }
const parseMoney=v=>{ const n=Number(String(v==null?'':v).replace(/[^0-9.]/g,'')); return isFinite(n)?n:0; };
const ymd=s=>String(s==null?'':s).slice(0,10);
async function listAll(name){ try{ const st=makeStore(name); const {blobs}=await st.list(); return (await Promise.all(blobs.map(b=>st.get(b.key,{type:'json'})))).filter(Boolean); }catch(e){ return []; } }

export const handler = async (event) => {
  const headers={'Content-Type':'application/json'};
  const p=verify((event.headers.authorization||event.headers.Authorization||'').replace('Bearer ',''));
  if(!p) return {statusCode:401,headers,body:JSON.stringify({error:'No autorizado'})};
  if(p.role!=='administracion') return {statusCode:403,headers,body:JSON.stringify({error:'Solo administración'})};
  const cfgStore=makeStore('pasem-config');

  // Guardar los montos recibidos (SNTE / registros)
  if(event.httpMethod==='POST'){
    let body={}; try{ body=JSON.parse(event.body||'{}'); }catch(e){}
    if(body.action==='set-montos'){
      const cfg=(await cfgStore.get('config',{type:'json'}))||{};
      cfg.usoMontos={ snte:parseMoney(body.snte), updatedAt:new Date().toISOString(), updatedBy:p.email||'usuario' };
      await cfgStore.setJSON('config', cfg);
      return {statusCode:200,headers,body:JSON.stringify({ ok:true, montos:cfg.usoMontos })};
    }
    return {statusCode:400,headers,body:JSON.stringify({error:'Acción no válida'})};
  }

  if(event.httpMethod!=='GET') return {statusCode:405,headers,body:JSON.stringify({error:'Método no permitido'})};
  const qp=event.queryStringParameters||{};
  const desde=ymd(qp.desde)||''; const hasta=ymd(qp.hasta)||'';
  const inRange=(d)=>{ d=ymd(d); if(!d) return !desde && !hasta; if(desde && d<desde) return false; if(hasta && d>hasta) return false; return true; };

  // --- Titulares: padrón base vs registro voluntario (aprobados) ---
  // El padrón base vive en el archivo base (beneficiarios.json); los registros voluntarios/altas en pasem-titulares.
  const tBase = Array.isArray(BASE_PADRON) ? BASE_PADRON.length : 0;
  const tits=await listAll('pasem-titulares');
  let tVol=0, tOtro=0;
  tits.forEach(t=>{ const o=String(t.origen||'').toLowerCase(); if(o==='registro-voluntario') tVol++; else tOtro++; });
  // Verificación cruzada: registros aprobados
  const regs=await listAll('pasem-registros');
  const regsAprob=regs.filter(r=>String(r.estado||'')==='aprobado').length;

  // --- Servicios (solicitudes) en el rango ---
  const sols=(await listAll('pasem-solicitudes')).filter(s=>inRange(s.fechaTramite||s.createdAt));
  let sAut=0, sCanc=0, sTram=0; const porTipoServicio={};
  sols.forEach(s=>{ if(s.cancelada) sCanc++; else if(s.autorizada) sAut++; else sTram++;
    const tt=String(s.tipoTramite||'(sin tipo)'); porTipoServicio[tt]=(porTipoServicio[tt]||0)+1; });

  // --- Pagos (órdenes pagadas) en el rango ---
  const ords=(await listAll('pasem-ordenes')).filter(o=>String(o.estado||'')==='pagada' && inRange(o.fechaPago||o.pagadaAt));
  let totalPagado=0; const porProveedor={}; const porTipoPago={}; const cirugias=[];
  ords.forEach(o=>{
    const recs=(o.receptores||[]).filter(r=>parseMoney(r.monto)>0);
    const totalOrden=recs.reduce((a,r)=>a+parseMoney(r.monto),0);
    totalPagado+=totalOrden;
    recs.forEach(r=>{ const prov=String(r.proveedor||r.tipo||'(sin proveedor)').trim()||'(sin proveedor)'; if(!porProveedor[prov]) porProveedor[prov]={monto:0,count:0}; porProveedor[prov].monto+=parseMoney(r.monto); porProveedor[prov].count++; });
    const tt=String(o.tipoTramite||'(sin tipo)'); if(!porTipoPago[tt]) porTipoPago[tt]={monto:0,count:0}; porTipoPago[tt].monto+=totalOrden; porTipoPago[tt].count++;
    const provsOrden=[...new Set(recs.map(r=>String(r.proveedor||'').trim()).filter(Boolean))].join(', ');
    cirugias.push({ fecha:ymd(o.fechaPago||o.pagadaAt), tipoTramite:o.tipoTramite||'', servicio:o.servicio||'', paciente:o.paciente||'', hospital:o.hospital||'', proveedor:provsOrden||(o.hospital||''), monto:totalOrden });
  });
  const rankProveedores=Object.keys(porProveedor).map(k=>({proveedor:k, monto:porProveedor[k].monto, count:porProveedor[k].count})).sort((a,b)=>b.monto-a.monto);
  const rankTipoPago=Object.keys(porTipoPago).map(k=>({tipo:k, monto:porTipoPago[k].monto, count:porTipoPago[k].count})).sort((a,b)=>b.monto-a.monto);
  cirugias.sort((a,b)=>String(b.fecha).localeCompare(String(a.fecha)));

  // --- Aportaciones recibidas (calculadas) ---
  const MONTO_APORTACION=3600; // $ por titular, tanto pago directo como FERPTTE
  const hoy=new Date();
  // Corte FERPTTE: todo lo entregado hasta el día 15 de un mes, FERPTTE lo paga ese mes.
  // Si hoy ya pasó el 15, el corte es el 15 de este mes; si no, el 15 del mes anterior.
  const y=hoy.getUTCFullYear(), mo=hoy.getUTCMonth();
  const corteFerptte=(hoy.getUTCDate()>=15
    ? new Date(Date.UTC(y, mo, 15))
    : new Date(Date.UTC(y, mo-1, 15))).toISOString().slice(0,10);
  const aprobados=regs.filter(r=>String(r.estado||'')==='aprobado');
  // Pago directo: cae automático al aprobar (su comprobante de pago ya se validó)
  const nPagoDirecto=aprobados.filter(r=>/pago directo/i.test(String((r.fields||{})['Modalidad']||''))).length;
  // FERPTTE: ya cobrado = entregado el día 15 (inclusive) o antes del corte
  const ferpttePagados=regs.filter(r=>r.entregadoFerptte && ymd(r.entregadoFerptteAt) && ymd(r.entregadoFerptteAt)<=corteFerptte);
  const nFerptte=ferpttePagados.length;
  // FERPTTE entregado después del corte (aún no pagado por FERPTTE) — informativo
  const nFerpttePendiente=regs.filter(r=>r.entregadoFerptte && ymd(r.entregadoFerptteAt) && ymd(r.entregadoFerptteAt)>corteFerptte).length;
  const aportPagoDirecto=nPagoDirecto*MONTO_APORTACION;
  const aportFerptte=nFerptte*MONTO_APORTACION;
  const aportTotal=aportPagoDirecto+aportFerptte;

  // --- Monto SNTE (manual, adicional) e índice de uso ---
  const cfg=(await cfgStore.get('config',{type:'json'}))||{};
  const um=cfg.usoMontos||{snte:0,updatedAt:''};
  const montoSnte=parseMoney(um.snte);
  const recibido=aportTotal+montoSnte;
  const indiceUso = recibido>0 ? (totalPagado/recibido) : null;

  return {statusCode:200,headers,body:JSON.stringify({
    ok:true, rango:{desde,hasta},
    titulares:{ base:tBase, voluntario:tVol, otro:tOtro, total:(tBase+tVol+tOtro), registrosAprobados:regsAprob },
    servicios:{ total:sols.length, autorizados:sAut, cancelados:sCanc, enTramite:sTram, porTipo:porTipoServicio },
    pagos:{ totalPagado, numOrdenes:ords.length, proveedores:rankProveedores, porTipo:rankTipoPago },
    cirugias,
    montos:{ snte:montoSnte, recibido, updatedAt:um.updatedAt||'',
      montoUnitario:MONTO_APORTACION, mesCorte:corteFerptte,
      pagoDirecto:{ titulares:nPagoDirecto, monto:aportPagoDirecto },
      ferptte:{ titulares:nFerptte, monto:aportFerptte, pendientes:nFerpttePendiente },
      aportaciones:aportTotal },
    indiceUso
  })};
};
