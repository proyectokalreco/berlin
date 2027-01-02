// Reglas de los códigos de producto: no se repiten ni se cambian.
const limpiar = (valor) => String(valor ?? '').trim();

// negocioId es null en las tablas que no tienen la columna (pan_, br_)
function guardianCodigos(supabase, tabla, negocioId) {
  const delNegocio = (q) => (negocioId ? q.eq('negocio_id', negocioId) : q);

  // Incluye los productos eliminados: su código sigue ocupado
  async function leerProductos() {
    const productos = [];
    for (let desde = 0; ; desde += 1000) {
      const { data, error } = await delNegocio(supabase.from(tabla).select('id, codigo_barras'))
        .not('codigo_barras', 'is', null)
        .order('id')
        .range(desde, desde + 999);
      if (error) throw error;
      productos.push(...(data || []));
      if (!data || data.length < 1000) return productos;
    }
  }

  async function dueno(codigo) {
    const { data, error } = await delNegocio(supabase.from(tabla).select('id, nombre'))
      .eq('codigo_barras', codigo)
      .limit(1);
    if (error) throw error;
    return data?.[0] || null;
  }

  const repetido = (codigo, d) => ({ status: 409, error: `El código ${codigo} ya lo tiene "${d.nombre}"` });

  // Producto nuevo con código digitado: devuelve el rechazo o null
  async function revisarNuevo(codigo) {
    const d = await dueno(codigo);
    return d ? repetido(codigo, d) : null;
  }

  // Edición: deja en `campos` solo un código que se pueda asignar. Devuelve el rechazo o null
  async function revisarEdicion(id, campos) {
    if (campos.codigo_barras === undefined) return null;
    const nuevo = limpiar(campos.codigo_barras);
    const { data: actual, error } = await supabase.from(tabla).select('codigo_barras').eq('id', id).single();
    if (error) throw error;
    delete campos.codigo_barras;
    const guardado = limpiar(actual?.codigo_barras);
    if (guardado) {
      return nuevo && nuevo !== guardado ? { status: 400, error: `El código ${guardado} no se puede cambiar` } : null;
    }
    if (!nuevo) return null;
    const d = await dueno(nuevo);
    if (d) return repetido(nuevo, d);
    campos.codigo_barras = nuevo;
    return null;
  }

  // Carga de Excel: prepara el código de cada fila. Lanza si la fila no se puede importar
  async function importador() {
    const porId = new Map((await leerProductos()).map((p) => [p.id, limpiar(p.codigo_barras)]));
    const usados = new Set(porId.values());
    return {
      actualizacion(id, payload) {
        const actual = porId.get(id);
        const nuevo = limpiar(payload.codigo_barras);
        if (actual && nuevo && nuevo !== actual) throw new Error(`El código ${actual} no se puede cambiar por ${nuevo}; la fila no se importó`);
        if (!actual && nuevo && usados.has(nuevo)) throw new Error(`El código ${nuevo} ya existe; la fila no se importó`);
        if (actual || !nuevo) delete payload.codigo_barras;
      },
      nuevo(payload) {
        if (usados.has(limpiar(payload.codigo_barras))) throw new Error(`El código ${payload.codigo_barras} ya existe; la fila no se importó`);
      },
      guardado(id, payload) {
        if (!payload.codigo_barras) return;
        usados.add(limpiar(payload.codigo_barras));
        if (id) porId.set(id, limpiar(payload.codigo_barras));
      },
    };
  }

  return { leerProductos, dueno, revisarNuevo, revisarEdicion, importador };
}

module.exports = { guardianCodigos };
