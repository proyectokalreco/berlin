const supabase = require('../../../config/supabase');
const { rangoDiaColombia } = require('../../../utils/fecha');

// Corregir el método de pago de una factura ya registrada (Facturación Diaria).
// No cambia total, productos ni stock. Caja (turno abierto), Facturación, Reportes y Libro Diario
// leen br_ventas en vivo; lo único guardado aparte es el resumen del turno CERRADO, y se ajusta aquí.

const ROLES_EDITAN = ['super_admin', 'admin', 'admin_berlin'];
const METODOS      = ['efectivo', 'transferencia', 'mixto', 'credito'];
const NOMBRES      = { efectivo: 'Efectivo', transferencia: 'Pago Electrónico', mixto: 'Mixto', credito: 'Crédito' };
const CATEGORIA    = 'cambio_metodo_pago';

const num      = (v) => parseFloat(v) || 0;
const redondea = (n) => Math.round(n * 100) / 100;
const pesos    = (n) => `$${num(n).toLocaleString('es-CO')}`;
const nombreMetodo = (m) => NOMBRES[m] || (m?.includes('qr') ? 'QR/Nequi' : m);

const fallo = (status, mensaje) => Object.assign(new Error(mensaje), { status });

// Cuánto de la venta va a cada columna del turno — mismo criterio que cerrarCaja.
const reparto = (v) => ({
  total_ventas_efectivo:
    v.metodo_pago === 'efectivo' ? num(v.total) : v.metodo_pago === 'mixto' ? num(v.monto_efectivo) : 0,
  total_ventas_transferencia:
    v.metodo_pago === 'transferencia' || v.metodo_pago?.includes('qr') ? num(v.total)
      : v.metodo_pago === 'mixto' ? num(v.monto_transferencia) : 0,
  total_credito: v.metodo_pago === 'credito' ? num(v.total) : 0,
});

// Filtro "sigue igual a como lo leí" (NULL necesita .is, no .eq)
const igual = (q, col, valor) => (valor === null || valor === undefined ? q.is(col, null) : q.eq(col, valor));

// Turno cerrado cuyo cierre contó esta venta, o null (turno abierto o venta fuera de turno).
const turnoCerradoDeVenta = async (venta) => {
  const { data: turno, error } = await supabase
    .from('br_turnos_caja')
    .select('id, fecha, apertura_at, cierre_at, total_ventas, num_ventas')
    .eq('estado', 'cerrado')
    .lte('apertura_at', venta.fecha)
    .gte('cierre_at', venta.fecha)
    .order('apertura_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!turno) return null;

  // cerrarTurnoHistorico liquida solo el día calendario del turno. Si este se cerró así y la venta
  // cae fuera de ese día, nunca entró en sus totales y no hay nada que ajustar.
  const dia = rangoDiaColombia(turno.fecha);
  const t   = new Date(venta.fecha).getTime();
  if (t >= new Date(dia.desde).getTime() && t <= new Date(dia.hasta).getTime()) return turno;

  const coincide = async (desde, hasta) => {
    const { data, error: e } = await supabase
      .from('br_ventas').select('total')
      .eq('estado', 'completada').gte('fecha', desde).lte('fecha', hasta);
    if (e) throw e;
    const suma = data.reduce((s, v) => s + num(v.total), 0);
    return Math.abs(suma - num(turno.total_ventas)) < 0.5 && data.length === Number(turno.num_ventas);
  };
  if (await coincide(turno.apertura_at, turno.cierre_at)) return turno;
  return (await coincide(dia.desde, dia.hasta)) ? null : turno;
};

// Suma la diferencia de cada bolsillo al turno cerrado. total_ventas (lo facturado) y el efectivo
// contado no cambian. Se reintenta si otro cambio tocó el turno entre la lectura y la escritura.
const ajustarTurno = async (turnoId, delta) => {
  const columnas = Object.keys(delta);
  for (let intento = 0; intento < 4; intento++) {
    const { data: actual, error } = await supabase
      .from('br_turnos_caja').select(columnas.join(', ')).eq('id', turnoId).single();
    if (error) throw error;
    const nuevos = {};
    columnas.forEach(c => { nuevos[c] = redondea(num(actual[c]) + delta[c]); });
    let q = supabase.from('br_turnos_caja').update(nuevos).eq('id', turnoId);
    columnas.forEach(c => { q = igual(q, c, actual[c]); });
    const { data, error: e } = await q.select('id');
    if (e) throw e;
    if (data?.length) return;
  }
  throw fallo(409, 'El cierre de ese turno se está modificando. Intenta de nuevo.');
};

const actualizarMovimientoMesa = async (ventaId, metodo_pago) => {
  const { error } = await supabase
    .from('br_movimientos_contables')
    .update({ metodo_pago })
    .eq('referencia_tipo', 'venta')
    .eq('referencia_id', ventaId)
    .eq('categoria', 'venta_mesa');
  if (error) throw error;
};

// ── PATCH /berlin/ventas/:id/metodo-pago
// body: { metodo_pago, monto_efectivo?, monto_transferencia?, cliente_id? }
const editarMetodoPago = async (req, res, next) => {
  try {
    if (!ROLES_EDITAN.includes(req.user.rol)) {
      return res.status(403).json({ error: 'Solo el administrador puede editar el método de pago' });
    }
    const { metodo_pago, monto_efectivo, monto_transferencia, cliente_id } = req.body;
    if (!METODOS.includes(metodo_pago)) return res.status(400).json({ error: 'Método de pago inválido' });

    const { data: venta, error: errVenta } = await supabase
      .from('br_ventas')
      .select('id, numero_venta, fecha, total, metodo_pago, monto_efectivo, monto_transferencia, saldo_pendiente, cliente_id, estado')
      .eq('id', req.params.id)
      .maybeSingle();
    if (errVenta) throw errVenta;
    if (!venta) return res.status(404).json({ error: 'Venta no encontrada' });
    if (venta.estado !== 'completada') return res.status(400).json({ error: 'No se puede editar una factura anulada' });
    if (venta.numero_venta.startsWith('DM-')) {
      return res.status(400).json({ error: 'Es una deuda manual, no una venta: se paga desde Clientes' });
    }
    if (metodo_pago === venta.metodo_pago && metodo_pago !== 'mixto') {
      return res.status(400).json({ error: `La factura ya está en ${nombreMetodo(metodo_pago)}` });
    }

    const total = num(venta.total);
    const nuevo = { metodo_pago, monto_efectivo: null, monto_transferencia: null, saldo_pendiente: null, cliente_id: venta.cliente_id };

    if (metodo_pago === 'mixto') {
      const efe = Number(monto_efectivo);
      const ele = Number(monto_transferencia);
      if (!(efe > 0) || !(ele > 0)) {
        return res.status(400).json({ error: 'El pago mixto necesita una parte en efectivo y otra electrónica' });
      }
      if (Math.abs(efe + ele - total) > 0.01) {
        return res.status(400).json({ error: `Efectivo + electrónico debe sumar ${pesos(total)}` });
      }
      nuevo.monto_efectivo = efe;
      nuevo.monto_transferencia = ele;
      if (venta.metodo_pago === 'mixto' && num(venta.monto_efectivo) === efe && num(venta.monto_transferencia) === ele) {
        return res.status(400).json({ error: 'La factura ya tiene ese reparto' });
      }
    }

    if (metodo_pago === 'credito') {
      const clienteId = cliente_id || venta.cliente_id;
      if (!clienteId) return res.status(400).json({ error: 'Para pasar a crédito debes elegir el cliente' });
      const { data: cliente, error } = await supabase
        .from('br_clientes').select('id').eq('id', clienteId).eq('activo', true).maybeSingle();
      if (error) throw error;
      if (!cliente) return res.status(400).json({ error: 'Cliente no encontrado' });
      nuevo.cliente_id = clienteId;
      nuevo.saldo_pendiente = total;
    }

    // Un crédito con abonos ya generó ingresos: cambiarlo contaría ese dinero dos veces.
    // El saldo también detecta los abonos generales, que no guardan la factura.
    if (venta.metodo_pago === 'credito') {
      const { data: abonos, error } = await supabase
        .from('br_abonos').select('id').eq('venta_id', venta.id).limit(1);
      if (error) throw error;
      const saldo = venta.saldo_pendiente === null ? total : num(venta.saldo_pendiente);
      if (abonos?.length || saldo < total) {
        return res.status(409).json({ error: 'Esta factura a crédito ya tiene abonos; no se puede cambiar el método de pago' });
      }
    }

    const turno = await turnoCerradoDeVenta(venta);
    const antes = reparto(venta);
    const despues = reparto({ ...nuevo, total });
    const delta = {};
    Object.keys(antes).forEach(c => { delta[c] = redondea(despues[c] - antes[c]); });

    // Solo se escribe si la venta sigue como se leyó (doble clic, otro administrador, un abono)
    let q = supabase.from('br_ventas').update(nuevo).eq('id', venta.id).eq('estado', 'completada').eq('metodo_pago', venta.metodo_pago);
    q = igual(q, 'monto_efectivo', venta.monto_efectivo);
    q = igual(q, 'saldo_pendiente', venta.saldo_pendiente);
    const { data: escritas, error: errUpd } = await q.select('id');
    if (errUpd) throw errUpd;
    if (!escritas?.length) return res.status(409).json({ error: 'La factura cambió mientras la editabas. Vuelve a abrirla.' });

    // supabase-js no tiene transacciones: si un paso falla se deshacen los anteriores
    const deshacer = [async () => {
      const { metodo_pago: m, monto_efectivo: e, monto_transferencia: t, saldo_pendiente: s, cliente_id: c } = venta;
      const { error } = await supabase.from('br_ventas')
        .update({ metodo_pago: m, monto_efectivo: e, monto_transferencia: t, saldo_pendiente: s, cliente_id: c })
        .eq('id', venta.id);
      if (error) throw error;
    }];
    try {
      if (turno) {
        await ajustarTurno(turno.id, delta);
        const inverso = {};
        Object.keys(delta).forEach(c => { inverso[c] = -delta[c]; });
        deshacer.push(() => ajustarTurno(turno.id, inverso));
      }
      await actualizarMovimientoMesa(venta.id, metodo_pago);
      deshacer.push(() => actualizarMovimientoMesa(venta.id, venta.metodo_pago));

      // Rastro de quién cambió qué. Monto 0 y categoría excluida del Libro Diario: no mueve dinero.
      const detalle = (v) => nombreMetodo(v.metodo_pago)
        + (v.metodo_pago === 'mixto' ? ` (${pesos(v.monto_efectivo)} + ${pesos(v.monto_transferencia)})` : '');
      const { error } = await supabase.from('br_movimientos_contables').insert({
        tipo:            'egreso',
        categoria:       CATEGORIA,
        concepto:        `${venta.numero_venta}: ${detalle(venta)} → ${detalle(nuevo)}`.slice(0, 200),
        monto:           0,
        metodo_pago,
        referencia_tipo: 'venta',
        referencia_id:   venta.id,
        turno_id:        turno?.id || null,
        registrado_por:  req.user.id,
      });
      if (error) throw error;
    } catch (err) {
      for (const paso of deshacer.reverse()) {
        try { await paso(); } catch (e) { console.error(`[metodo-pago] no se pudo deshacer ${venta.numero_venta}:`, e); }
      }
      throw err;
    }

    res.json({ ok: true, id: venta.id, ...nuevo, turno_ajustado: turno ? { id: turno.id, fecha: turno.fecha } : null });
  } catch (err) { next(err); }
};

// Historial de cambios de una factura, para "Ver detalle"
const cambiosMetodoPago = async (ventaId) => {
  const { data, error } = await supabase
    .from('br_movimientos_contables')
    .select('id, concepto, created_at, usuario:registrado_por(nombre)')
    .eq('referencia_id', ventaId)
    .eq('categoria', CATEGORIA)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
};

module.exports = { editarMetodoPago, cambiosMetodoPago };
