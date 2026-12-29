import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Loader2, Pencil, Search, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { api } from '../../../lib/api'
import { coincide } from '../../../lib/buscar'
import { fmtDinero, soloDigitos } from '../../../lib/dinero'

const fmt = (n: number) =>
  new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(n)

type Metodo = 'efectivo' | 'transferencia' | 'mixto' | 'credito'

const METODOS: { id: Metodo; label: string }[] = [
  { id: 'efectivo',      label: 'Efectivo' },
  { id: 'transferencia', label: 'Pago Electrónico' },
  { id: 'mixto',         label: 'Mixto' },
  { id: 'credito',       label: 'Crédito' },
]

// Todo lo que muestra dinero por método de pago, para que se refresque tras el cambio
const CONSULTAS = [
  'ventas-facturacion', 'caja-historial', 'ventas-turno-actual', 'ventas-resumen-hoy',
  'pan-movimientos-resumen', 'pan-gran-bolsa', 'pan-movimientos-todos', 'pan-libro-diario',
  'rep-ventas-detalle', 'rep-vendidos', 'rep-mov-resumen', 'rep-libro',
  'clientes-resumen', 'cliente-saldo', 'cuentas-por-cobrar',
]

interface VentaEditable {
  id: string
  numero_venta: string
  total: number
  metodo_pago: string
  monto_efectivo?: number | null
  monto_transferencia?: number | null
  cliente?: { id: string; nombre: string } | null
}

interface Cliente { id: string; nombre: string; telefono?: string }

export default function ModalMetodoPago({ venta, onClose }: { venta: VentaEditable; onClose: () => void }) {
  const queryClient = useQueryClient()
  const total = Number(venta.total)

  const [metodo,      setMetodo]      = useState(venta.metodo_pago)
  const [efectivo,    setEfectivo]    = useState(venta.metodo_pago === 'mixto' ? String(Math.round(Number(venta.monto_efectivo ?? 0))) : '')
  const [electronico, setElectronico] = useState(venta.metodo_pago === 'mixto' ? String(Math.round(Number(venta.monto_transferencia ?? 0))) : '')
  const [cliente,     setCliente]     = useState<Cliente | null>(venta.cliente ?? null)
  const [busqueda,    setBusqueda]    = useState('')

  const { data: clientes = [], isLoading: cargandoClientes, isError: errorClientes } = useQuery<Cliente[]>({
    queryKey: ['clientes-picker-pos'],
    queryFn:  () => api.get('/berlin/clientes', { params: { limit: 1000 } }).then(r => r.data),
    enabled:  metodo === 'credito',
    staleTime: 60_000,
  })
  const clientesFiltrados = useMemo(
    () => clientes.filter(c => coincide(busqueda, c.nombre, c.telefono)),
    [clientes, busqueda],
  )

  const efe = Number(efectivo) || 0
  const ele = Number(electronico) || 0
  const falta = total - efe - ele
  const mixtoOk = efe > 0 && ele > 0 && Math.abs(falta) < 0.01
  const cambio = metodo !== venta.metodo_pago
    || (metodo === 'mixto' && (efe !== Number(venta.monto_efectivo ?? 0) || ele !== Number(venta.monto_transferencia ?? 0)))
  const puedeGuardar = cambio && (metodo !== 'mixto' || mixtoOk) && (metodo !== 'credito' || !!cliente)

  const guardar = useMutation({
    mutationFn: () => api.patch(`/berlin/ventas/${venta.id}/metodo-pago`, {
      metodo_pago: metodo,
      ...(metodo === 'mixto'   ? { monto_efectivo: efe, monto_transferencia: ele } : {}),
      ...(metodo === 'credito' ? { cliente_id: cliente?.id } : {}),
    }).then(r => r.data),
    onSuccess: (data) => {
      CONSULTAS.forEach(k => queryClient.invalidateQueries({ queryKey: [k] }))
      toast.success(data.turno_ajustado
        ? `Método de pago actualizado. También se ajustó el cierre del ${data.turno_ajustado.fecha}.`
        : 'Método de pago actualizado')
      onClose()
    },
    onError: (e: any) => {
      toast.error(e?.response?.data?.error ?? 'No se pudo guardar. Revisa la conexión e intenta de nuevo.')
    },
  })

  const inputCls = `w-full bg-brand-dark border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white
                    placeholder:text-gray-600 focus:outline-none focus:border-violet-500/50`

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
      <div className="bg-[#2C2925] rounded-2xl w-full max-w-sm border border-white/10 shadow-2xl flex flex-col max-h-[90vh]">
        <div className="flex items-center gap-3 px-5 py-4 border-b border-white/10 flex-shrink-0">
          <div className="w-9 h-9 rounded-xl bg-violet-500/15 flex items-center justify-center flex-shrink-0">
            <Pencil size={15} className="text-violet-400"/>
          </div>
          <div className="min-w-0">
            <h3 className="text-white font-bold">Editar método de pago</h3>
            <p className="text-[11px] text-gray-500 truncate">{venta.numero_venta}</p>
          </div>
          <button onClick={onClose} disabled={guardar.isPending} aria-label="Cerrar"
            className="ml-auto w-8 h-8 flex items-center justify-center text-gray-400 hover:text-white hover:bg-white/10 rounded-xl">
            <X size={16}/>
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto flex-1">
          <div className="grid grid-cols-2 gap-2">
            {METODOS.map(m => (
              <button key={m.id} onClick={() => setMetodo(m.id)} aria-pressed={metodo === m.id}
                className={`px-3 py-2.5 rounded-xl text-xs font-semibold border text-left min-h-[44px] transition-colors ${
                  metodo === m.id
                    ? 'bg-violet-500 text-white border-violet-500'
                    : 'bg-brand-dark text-gray-400 border-white/10 hover:border-violet-500/40'}`}>
                {m.label}
              </button>
            ))}
          </div>

          {metodo === 'mixto' && (
            <div className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <label className="text-xs text-gray-400 space-y-1.5">
                  <span className="block">Efectivo</span>
                  <input type="text" inputMode="numeric" value={fmtDinero(efectivo)} placeholder="0"
                    onChange={e => setEfectivo(soloDigitos(e.target.value))} className={inputCls}/>
                </label>
                <label className="text-xs text-gray-400 space-y-1.5">
                  <span className="block">Electrónico</span>
                  <input type="text" inputMode="numeric" value={fmtDinero(electronico)} placeholder="0"
                    onChange={e => setElectronico(soloDigitos(e.target.value))} className={inputCls}/>
                </label>
              </div>
              {!mixtoOk && (
                <p className="text-xs text-amber-400">
                  {Math.abs(falta) < 0.01 ? 'Las dos partes deben ser mayores que cero'
                    : falta > 0 ? `Faltan ${fmt(falta)}` : `Sobran ${fmt(-falta)}`}
                </p>
              )}
            </div>
          )}

          {metodo === 'credito' && (
            cliente ? (
              <div className="bg-blue-500/10 border border-blue-500/30 rounded-xl p-3 flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-semibold text-white truncate">{cliente.nombre}</p>
                  <p className="text-xs text-blue-400">
                    {venta.metodo_pago === 'credito' ? 'Cliente de esta deuda' : `Quedará debiendo ${fmt(total)}`}
                  </p>
                </div>
                {venta.metodo_pago !== 'credito' && (
                  <button onClick={() => setCliente(null)} aria-label="Cambiar cliente" className="text-gray-500 hover:text-red-400 p-1">
                    <X size={14}/>
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-2">
                <div className="relative">
                  <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-500 pointer-events-none"/>
                  <input value={busqueda} onChange={e => setBusqueda(e.target.value)} placeholder="Buscar cliente…"
                    className={`${inputCls} pl-9`}/>
                </div>
                <div className="bg-brand-dark rounded-xl border border-white/5 max-h-[160px] overflow-y-auto divide-y divide-white/5">
                  {clientesFiltrados.map(c => (
                    <button key={c.id} onClick={() => setCliente(c)}
                      className="w-full p-2.5 text-left hover:bg-white/5 transition-colors">
                      <p className="text-sm text-white truncate">{c.nombre}</p>
                      {c.telefono && <p className="text-[10px] text-gray-500">{c.telefono}</p>}
                    </button>
                  ))}
                  {clientesFiltrados.length === 0 && (
                    <p className="p-3 text-xs text-gray-500">
                      {cargandoClientes ? 'Cargando…' : errorClientes ? 'No se pudieron cargar los clientes'
                        : 'Sin resultados. Crea el cliente en el módulo Clientes.'}
                    </p>
                  )}
                </div>
              </div>
            )
          )}

          <p className="text-xs text-gray-500">
            Total de la venta: <strong className="text-white">{fmt(total)}</strong> — no se modifica.
          </p>
          <p className="text-xs text-gray-500">
            Si el turno de esta venta ya se cerró, su cierre se actualiza y la diferencia del arqueo puede cambiar frente al tiquete impreso.
          </p>
        </div>

        <div className="px-5 pb-5 pt-3 border-t border-white/10 flex gap-3 flex-shrink-0">
          <button onClick={onClose} disabled={guardar.isPending}
            className="flex-1 py-3 rounded-xl border border-white/10 text-gray-400 text-sm min-h-[48px]">
            Cancelar
          </button>
          <button onClick={() => guardar.mutate()} disabled={!puedeGuardar || guardar.isPending}
            className="flex-1 flex items-center justify-center gap-2 py-3 rounded-xl bg-violet-500 hover:bg-violet-600
                       text-white font-bold text-sm min-h-[48px] disabled:opacity-50 disabled:cursor-not-allowed">
            {guardar.isPending && <Loader2 size={15} className="animate-spin"/>}
            {guardar.isPending ? 'Guardando…' : 'Guardar cambio'}
          </button>
        </div>
      </div>
    </div>
  )
}
