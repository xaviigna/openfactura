/**
 * Piezas que comparten la representación gráfica de página (`generarPdfDte`) y el ticket térmico
 * (`generarTicketTermico`): limpieza de texto, formato de montos, partición en líneas, dirección y la
 * tabla del resumen. Así los dos formatos imprimen los mismos totales, en el mismo orden.
 */
import type { PDFFont } from 'pdf-lib'
import { distritosDe, municipiosDe, valorCatalogo } from '../catalogs'

/** Helvetica estándar usa WinAnsi: se sustituye lo que no puede codificar. */
export const limpiar = (texto: unknown) =>
  String(texto ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF€–—‘’“”•…]/g, '?')

export const vacio = (v: unknown) => v === null || v === undefined || v === ''

/** `$1,234.50`; un monto negativo lleva el signo delante del símbolo: `-$5.00`. */
export const dinero = (v: unknown) => {
  const n = Number(v ?? 0)
  const abs = Math.abs(n).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  const esCero = Number(abs.replace(/,/g, '')) === 0
  return `${n < 0 && !esCero ? '-' : ''}$${abs}`
}

export const numero = (v: unknown) =>
  Number(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 })

/** Parte un texto en líneas que caben en `ancho`; una palabra más larga se corta. Vacío da `[]`. */
export function partir(texto: string, fuente: PDFFont, tamano: number, ancho: number): string[] {
  const limpio = limpiar(texto).trim()
  if (!limpio) return []
  const lineas: string[] = []
  let actual = ''
  for (const palabra of limpio.split(' ')) {
    let resto = palabra
    while (fuente.widthOfTextAtSize(resto, tamano) > ancho) {
      let corte = resto.length - 1
      while (corte > 1 && fuente.widthOfTextAtSize(resto.slice(0, corte), tamano) > ancho) corte--
      if (actual) {
        lineas.push(actual)
        actual = ''
      }
      lineas.push(resto.slice(0, corte))
      resto = resto.slice(corte)
    }
    const candidato = actual ? `${actual} ${resto}` : resto
    if (fuente.widthOfTextAtSize(candidato, tamano) > ancho) {
      lineas.push(actual)
      actual = resto
    } else actual = candidato
  }
  if (actual) lineas.push(actual)
  return lineas
}

/** Complemento, distrito, municipio y departamento con sus nombres de catálogo. */
export function direccion(d: any): string | null {
  if (!d) return null
  const depto = d.departamento as string | undefined
  const distrito = depto ? distritosDe(depto).find((v) => v.codigo === d.distrito)?.valor : undefined
  const municipio = depto
    ? municipiosDe(depto).find((v) => v.codigo === d.municipio)?.valor
    : undefined
  const partes = [
    d.complemento,
    distrito,
    municipio,
    depto ? valorCatalogo('CAT-012', depto) : undefined,
  ]
  return partes.filter(Boolean).join(', ') || null
}

export const nombreDocumento = (codigo: unknown) =>
  vacio(codigo) ? null : (valorCatalogo('CAT-022', String(codigo)) ?? String(codigo))

/**
 * Filas del resumen, en el orden del diseño sugerido. `siempre`: se imprime aunque valga 0. `corta`:
 * etiqueta breve para el ticket de 58 mm (la página usa `etiqueta`, la oficial).
 */
export const FILAS_RESUMEN: ReadonlyArray<{
  clave: string
  etiqueta: string
  siempre: boolean
  corta?: string
}> = [
  { clave: 'totalNoSuj', etiqueta: 'Total de operaciones no sujetas', siempre: true, corta: 'Total no sujetas' },
  { clave: 'totalExenta', etiqueta: 'Total de operaciones exentas', siempre: true, corta: 'Total exentas' },
  { clave: 'totalGravada', etiqueta: 'Total de operaciones gravadas', siempre: true, corta: 'Total gravadas' },
  { clave: 'exportacion', etiqueta: 'Total de operaciones de exportación', siempre: false, corta: 'Exportaciones' },
  { clave: 'totalCompra', etiqueta: 'Total de operaciones', siempre: true },
  { clave: 'totalCompraExcluidos', etiqueta: 'Total de compras a sujetos excluidos', siempre: false, corta: 'Compras a excluidos' },
  { clave: 'totalSujetoRetencion', etiqueta: 'Total monto sujeto a retención', siempre: true, corta: 'Sujeto a retención' },
  { clave: 'subTotalVentas', etiqueta: 'Suma de operaciones', siempre: true },
  { clave: 'descuNoSuj', etiqueta: 'Descuento global a ventas no sujetas', siempre: true, corta: 'Desc. global no sujetas' },
  { clave: 'descuExenta', etiqueta: 'Descuento global a ventas exentas', siempre: true, corta: 'Desc. global exentas' },
  { clave: 'descuGravada', etiqueta: 'Descuento global a ventas gravadas', siempre: true, corta: 'Desc. global gravadas' },
  { clave: 'descu', etiqueta: 'Descuento global al total de operaciones', siempre: true, corta: 'Descuento global' },
  { clave: '@tributos', etiqueta: '', siempre: false },
  { clave: 'seguro', etiqueta: 'Seguro', siempre: false },
  { clave: 'flete', etiqueta: 'Flete', siempre: false },
  { clave: 'totalSeguro', etiqueta: 'Seguro', siempre: false },
  { clave: 'totalFlete', etiqueta: 'Flete', siempre: false },
  { clave: 'subTotal', etiqueta: 'Sub-Total', siempre: true },
  { clave: 'ivaPerci', etiqueta: 'IVA Percibido', siempre: false, corta: 'IVA percibido' },
  { clave: 'ivaRete', etiqueta: 'IVA Retenido', siempre: true, corta: 'IVA retenido' },
  { clave: 'totalIva', etiqueta: 'IVA 13%', siempre: false },
  { clave: 'reteRenta', etiqueta: 'Retención Renta', siempre: true, corta: 'Retención renta' },
  { clave: 'montoTotalOperacion', etiqueta: 'Monto Total de la Operación', siempre: true, corta: 'Monto total de la operación' },
  { clave: 'totalNoGravado', etiqueta: 'Total cargos / abonos que no afectan la base imponible', siempre: true, corta: 'Cargos / abonos no afectos' },
  { clave: 'totalNoOnerosas', etiqueta: 'Transferencias de bienes no onerosas', siempre: false, corta: 'Transf. no onerosas' },
  { clave: 'saldoFavor', etiqueta: 'Saldo a favor', siempre: false },
  { clave: 'totalIvaRetenido', etiqueta: 'Total IVA retenido', siempre: true },
  { clave: 'totalPagar', etiqueta: 'Total a Pagar', siempre: true },
  { clave: 'total', etiqueta: 'Total', siempre: true },
  { clave: 'valorTotal', etiqueta: 'Total de la donación', siempre: true },
]

/** Totales que se imprimen resaltados. */
export const FINALES = new Set(['totalPagar', 'total', 'totalIvaRetenido', 'valorTotal'])
