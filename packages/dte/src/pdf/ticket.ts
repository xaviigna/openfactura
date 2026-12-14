/**
 * Ticket térmico de 58 mm para un DTE, en blanco y negro, pensado para el punto de venta.
 *
 * No sustituye la representación gráfica de página (`generarPdfDte`), que sigue el diseño sugerido
 * del Manual Funcional (XXII) y es la oficial de los CCF, notas de crédito y notas de débito. Este
 * formato es una impresión compacta: cada ítem ocupa pocas líneas y se omiten las secciones vacías.
 * Los valores salen del JSON, sin recalcular (Normativa 2.0, Anexo I, regla 4), y el resumen usa la
 * misma tabla de filas que la página (`comun.ts`). Van el código de generación, el número de
 * control y el sello de recepción; el QR de consulta pública (Manual Técnico, sección 5) sólo si el
 * documento trae fecha de emisión y ambiente 00 o 01.
 *
 * pdf-lib y qrcode-generator son JS puro: funciona en Node y Cloudflare Workers.
 */
import { PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts } from 'pdf-lib'
import qrcode from 'qrcode-generator'
import { valorCatalogo } from '../catalogs'
import { urlConsultaPublica } from '../ids'
import { tipoDeDocumento } from '../schemas'
import { NOMBRES_DTE, type Dte } from '../types'
import {
  dinero,
  direccion,
  FILAS_RESUMEN,
  FINALES,
  limpiar,
  nombreDocumento,
  numero,
  partir,
  vacio,
} from './comun'

/** Ancho de un rollo de 58 mm, en puntos PDF (72 pt = 1 in). */
export const ANCHO_TICKET_PT = (58 * 72) / 25.4

const PT_POR_MM = 72 / 25.4
const MARGEN_Y = 3 * PT_POR_MM
/** Por debajo del tope histórico de página (14400 pt) para que visores y impresoras lo abran. */
const TOPE_PAGINA = 980

/** Una cabeza térmica de «58 mm» imprime unos 48 mm; el resto del papel queda sin tinta. */
const ANCHO_IMPRIMIBLE_MM = 48
const ANCHO_IMPRIMIBLE_MIN_MM = 30
const ANCHO_IMPRIMIBLE_MAX_MM = 54

/** Tamaños mínimos de lo que se lee en el mostrador: ítems y montos. */
const TAM_ITEM = 6.8
const TAM_MONTO = 6.5
const MAX_LINEAS_DESCRIPCION = 3

const NEGRO = rgb(0, 0, 0)
const BLANCO = rgb(1, 1, 1)

export interface OpcionesTicket {
  /** Nombre en el campo «Producer» de los metadatos del PDF (por defecto «Open Factura»). */
  productor?: string
  /**
   * Ancho, en mm, de la zona donde se imprime, centrada en el papel de 58 mm. Por defecto 48, lo que
   * imprime una cabeza térmica típica; entre 30 y 54. Con 54 se aprovecha casi todo el rollo, pero
   * muchas impresoras recortan los bordes.
   */
  anchoImprimible?: number
}

/** Posición horizontal de la zona imprimible dentro del rollo. */
interface Geo {
  margenX: number
  contenido: number
}

function geometria(anchoMm: number | undefined): Geo {
  const mm = anchoMm ?? ANCHO_IMPRIMIBLE_MM
  if (!Number.isFinite(mm) || mm < ANCHO_IMPRIMIBLE_MIN_MM || mm > ANCHO_IMPRIMIBLE_MAX_MM) {
    throw new RangeError(
      `anchoImprimible debe estar entre ${ANCHO_IMPRIMIBLE_MIN_MM} y ${ANCHO_IMPRIMIBLE_MAX_MM} mm`,
    )
  }
  const contenido = mm * PT_POR_MM
  return { margenX: (ANCHO_TICKET_PT - contenido) / 2, contenido }
}

/** Parte una URL después de `?`, `&`, `=` o `-`, para no cortar un segmento del código de generación. */
function partirEnCortes(url: string, fuente: PDFFont, tamano: number, ancho: number): string[] {
  const s = limpiar(url).trim()
  if (!s) return []
  const trozos: string[] = []
  let buf = ''
  for (const ch of s) {
    buf += ch
    if (ch === '?' || ch === '&' || ch === '=' || ch === '-') {
      trozos.push(buf)
      buf = ''
    }
  }
  if (buf) trozos.push(buf)
  const lineas: string[] = []
  let linea = ''
  for (const trozo of trozos) {
    if (fuente.widthOfTextAtSize(trozo, tamano) > ancho) {
      if (linea) lineas.push(linea)
      linea = ''
      lineas.push(...partir(trozo, fuente, tamano, ancho))
      continue
    }
    const candidato = linea + trozo
    if (linea && fuente.widthOfTextAtSize(candidato, tamano) > ancho) {
      lineas.push(linea)
      linea = trozo
    } else linea = candidato
  }
  if (linea) lineas.push(linea)
  return lineas
}

function unaLinea(texto: string, fuente: PDFFont, tamano: number, ancho: number): string {
  const s = limpiar(texto).trim()
  if (!s || fuente.widthOfTextAtSize(s, tamano) <= ancho) return s
  let corte = s.length
  while (corte > 1 && fuente.widthOfTextAtSize(`${s.slice(0, corte)}…`, tamano) > ancho) corte--
  return `${s.slice(0, Math.max(corte, 1))}…`
}

/** Como `partir`, pero con un tope de líneas: si sobra texto, la última termina en «…». */
function partirHasta(
  texto: string,
  fuente: PDFFont,
  tamano: number,
  ancho: number,
  maximo: number,
): string[] {
  const lineas = partir(texto, fuente, tamano, ancho)
  if (lineas.length <= maximo) return lineas
  const cola = lineas.slice(maximo - 1).join(' ')
  return [...lineas.slice(0, maximo - 1), unaLinea(cola, fuente, tamano, ancho)]
}

interface Trazo {
  alto: number
  dibujar: (page: PDFPage, yArriba: number) => void
}

const espacio = (alto: number): Trazo => ({ alto, dibujar() {} })

type Alinear = 'izquierda' | 'centro' | 'derecha'

function textoLineas(
  g: Geo,
  lineas: string[],
  fuente: PDFFont,
  tam: number,
  alinear: Alinear = 'izquierda',
): Trazo {
  const paso = tam + 1.7
  return {
    alto: lineas.length * paso,
    dibujar(page, yArriba) {
      lineas.forEach((l, i) => {
        const w = fuente.widthOfTextAtSize(l, tam)
        const x =
          alinear === 'centro'
            ? g.margenX + (g.contenido - w) / 2
            : alinear === 'derecha'
              ? g.margenX + g.contenido - w
              : g.margenX
        page.drawText(l, { x, y: yArriba - tam - i * paso, size: tam, font: fuente, color: NEGRO })
      })
    },
  }
}

function texto(
  g: Geo,
  valor: string,
  fuente: PDFFont,
  tam: number,
  alinear: Alinear = 'izquierda',
): Trazo {
  return textoLineas(g, partir(valor, fuente, tam, g.contenido), fuente, tam, alinear)
}

/**
 * Etiqueta a la izquierda y valor a la derecha. Si no caben en el ancho del rollo, la etiqueta
 * queda arriba y el valor abajo, alineado a la derecha: no se recorta el dato.
 */
function fila(g: Geo, etiqueta: string, valor: string, fuente: PDFFont, tam = TAM_MONTO): Trazo {
  const der = limpiar(valor)
  const wDer = der ? fuente.widthOfTextAtSize(der, tam) : 0
  const wIzq = fuente.widthOfTextAtSize(limpiar(etiqueta), tam)
  if (wIzq + wDer + 6 > g.contenido) {
    return grupo([texto(g, etiqueta, fuente, tam), texto(g, der || '-', fuente, tam, 'derecha')])
  }
  return filaEnLinea(g, etiqueta, der, fuente, tam, wDer)
}

function filaEnLinea(
  g: Geo,
  etiqueta: string,
  der: string,
  fuente: PDFFont,
  tam: number,
  wDer: number,
): Trazo {
  const paso = tam + 2
  return {
    alto: paso,
    dibujar(page, yArriba) {
      const izq = unaLinea(etiqueta, fuente, tam, Math.max(16, g.contenido - wDer - 4))
      const y = yArriba - tam
      if (izq) page.drawText(izq, { x: g.margenX, y, size: tam, font: fuente, color: NEGRO })
      if (der) {
        page.drawText(der, {
          x: g.margenX + g.contenido - wDer,
          y,
          size: tam,
          font: fuente,
          color: NEGRO,
        })
      }
    },
  }
}

function regla(g: Geo): Trazo {
  return {
    alto: 5,
    dibujar(page, yArriba) {
      const y = yArriba - 2.4
      page.drawLine({
        start: { x: g.margenX, y },
        end: { x: g.margenX + g.contenido, y },
        thickness: 0.6,
        color: NEGRO,
      })
    },
  }
}

function aviso(g: Geo, lineas: string[], fuente: PDFFont): Trazo {
  const tam = 6.5
  const paso = tam + 1.8
  const alto = lineas.length * paso + 5
  return {
    alto,
    dibujar(page, yArriba) {
      page.drawRectangle({
        x: g.margenX,
        y: yArriba - alto,
        width: g.contenido,
        height: alto,
        color: NEGRO,
      })
      lineas.forEach((l, i) => {
        const s = limpiar(l)
        const w = fuente.widthOfTextAtSize(s, tam)
        page.drawText(s, {
          x: g.margenX + (g.contenido - w) / 2,
          y: yArriba - 2.6 - tam - i * paso,
          size: tam,
          font: fuente,
          color: BLANCO,
        })
      })
    },
  }
}

function bandaTotal(g: Geo, etiqueta: string, valor: string, fuente: PDFFont): Trazo {
  const tam = 8
  const alto = tam + 7
  return {
    alto,
    dibujar(page, yArriba) {
      page.drawRectangle({
        x: g.margenX,
        y: yArriba - alto,
        width: g.contenido,
        height: alto,
        color: NEGRO,
      })
      const y = yArriba - alto + (alto - tam) / 2 + 0.4
      page.drawText(limpiar(etiqueta), {
        x: g.margenX + 3,
        y,
        size: tam,
        font: fuente,
        color: BLANCO,
      })
      const v = limpiar(valor)
      const w = fuente.widthOfTextAtSize(v, tam)
      page.drawText(v, {
        x: g.margenX + g.contenido - w - 3,
        y,
        size: tam,
        font: fuente,
        color: BLANCO,
      })
    },
  }
}

function codigoQr(g: Geo, url: string): Trazo {
  const qr = qrcode(0, 'M')
  qr.addData(url)
  qr.make()
  const n = qr.getModuleCount()
  const lado = Math.min(g.contenido - 8, 98)
  const m = lado / n
  const alto = lado + 4
  return {
    alto,
    dibujar(page, yArriba) {
      const x0 = g.margenX + (g.contenido - lado) / 2
      const y0 = yArriba - 1
      for (let f = 0; f < n; f++) {
        for (let c = 0; c < n; c++) {
          if (!qr.isDark(f, c)) continue
          page.drawRectangle({
            x: x0 + c * m,
            y: y0 - (f + 1) * m,
            width: m + 0.08,
            height: m + 0.08,
            color: NEGRO,
          })
        }
      }
    },
  }
}

function firmas(g: Geo, receptor: string | null, emisor: string | null, fuente: PDFFont): Trazo {
  const tam = 6
  const bloque = (nombre: string | null) => 16 + tam + 2 + (nombre ? tam + 2 : 0)
  const alto = bloque(receptor) + bloque(emisor) + 4
  const dibujarUna = (page: PDFPage, y: number, etiqueta: string, nombre: string | null) => {
    const yLinea = y - 11
    page.drawLine({
      start: { x: g.margenX + 8, y: yLinea },
      end: { x: g.margenX + g.contenido - 8, y: yLinea },
      thickness: 0.7,
      color: NEGRO,
    })
    const et = limpiar(etiqueta)
    const w = fuente.widthOfTextAtSize(et, tam)
    page.drawText(et, {
      x: g.margenX + (g.contenido - w) / 2,
      y: yLinea - tam - 2,
      size: tam,
      font: fuente,
      color: NEGRO,
    })
    if (!nombre) return
    const nom = unaLinea(nombre, fuente, tam, g.contenido)
    const wn = fuente.widthOfTextAtSize(nom, tam)
    page.drawText(nom, {
      x: g.margenX + (g.contenido - wn) / 2,
      y: yLinea - tam - 2 - (tam + 2),
      size: tam,
      font: fuente,
      color: NEGRO,
    })
  }
  return {
    alto,
    dibujar(page, yArriba) {
      dibujarUna(page, yArriba, 'Firma del receptor', receptor)
      dibujarUna(page, yArriba - bloque(receptor), 'Firma del emisor', emisor)
    },
  }
}

function grupo(partes: Trazo[]): Trazo {
  const vivos = partes.filter((p) => p.alto > 0)
  return {
    alto: vivos.reduce((s, p) => s + p.alto, 0),
    dibujar(page, yArriba) {
      let y = yArriba
      for (const p of vivos) {
        p.dibujar(page, y)
        y -= p.alto
      }
    },
  }
}

/** Montos de la línea, tal cual vienen en el ítem. No se multiplica cantidad por precio. */
const COLUMNAS_MONTO: Array<[clave: string, etiqueta: string]> = [
  ['ventaGravada', 'Gravada'],
  ['ventaExenta', 'Exenta'],
  ['ventaNoSuj', 'No suj.'],
  ['noGravado', 'No afecto'],
  ['compra', 'Compra'],
  ['exportaciones', 'Export.'],
  ['valor', 'Valor'],
  ['montoSujetoGrav', 'Sujeto'],
  ['ivaRetenido', 'IVA ret.'],
]

/** Con un solo monto, sólo lo exento y lo no sujeto llevan etiqueta: sin ella parecerían gravados. */
const ROTULADAS_SI_SOLAS = new Set(['ventaExenta', 'ventaNoSuj'])

/** Pares [etiqueta, monto] de la línea; un solo par va sin etiqueta salvo exenta y no sujeta. */
function montosDeItem(it: any): Array<[etiqueta: string, monto: string]> {
  const con = COLUMNAS_MONTO.filter(([k]) => typeof it[k] === 'number' && Number(it[k]) !== 0)
  const elegidas = con.length
    ? con
    : COLUMNAS_MONTO.filter(([k]) => typeof it[k] === 'number').slice(0, 1)
  return elegidas.map(([k, et]) => [
    elegidas.length > 1 || ROTULADAS_SI_SOLAS.has(k) ? et : '',
    dinero(it[k]),
  ])
}

function itemTrazo(g: Geo, it: any, indice: number, normal: PDFFont, negrita: PDFFont): Trazo {
  const n = it.numItem ?? it.noItem ?? indice + 1
  const codigo = it.codigo ? `[${it.codigo}] ` : ''
  const desc = partirHasta(
    `${n}. ${codigo}${it.descripcion ?? ''}`,
    negrita,
    TAM_ITEM,
    g.contenido,
    MAX_LINEAS_DESCRIPCION,
  )
  const unidad =
    it.uniMedida == null ? '' : (valorCatalogo('CAT-014', it.uniMedida) ?? String(it.uniMedida))
  const cant = it.cantidad == null ? '' : numero(it.cantidad)
  const precio =
    it.precioUni != null ? dinero(it.precioUni) : it.valorUni != null ? dinero(it.valorUni) : ''
  const descuento =
    typeof it.montoDescu === 'number' && it.montoDescu !== 0 ? `desc ${dinero(it.montoDescu)}` : ''
  const izq = [cant, unidad, precio ? `x ${precio}` : '', descuento].filter(Boolean).join(' ')
  const montos = montosDeItem(it)
  const lineaMonto: Trazo[] =
    montos.length <= 1
      ? [
          fila(
            g,
            izq || ' ',
            montos[0] ? `${montos[0][0]} ${montos[0][1]}`.trim() : '',
            normal,
            TAM_MONTO,
          ),
        ]
      : [
          ...(izq ? [texto(g, izq, normal, TAM_MONTO)] : []),
          ...montos.map(([et, valor]) => fila(g, et, valor, normal, TAM_MONTO)),
        ]
  return grupo([textoLineas(g, desc, negrita, TAM_ITEM), ...lineaMonto, espacio(1.5)])
}

/** Filas «siempre» de la página que el ticket omite cuando valen 0, para no gastar rollo. */
const OMITIR_EN_CERO = new Set([
  'descuNoSuj',
  'descuExenta',
  'descuGravada',
  'descu',
  'ivaRete',
  'reteRenta',
  'totalNoGravado',
])

/** El total que va en la banda negra, el primero que traiga el documento. */
const BANDA_TOTAL: Array<[clave: string, etiqueta: string]> = [
  ['totalPagar', 'TOTAL A PAGAR'],
  ['total', 'TOTAL'],
  ['valorTotal', 'TOTAL DONACIÓN'],
  ['totalIvaRetenido', 'TOTAL IVA RETENIDO'],
  ['montoTotalOperacion', 'MONTO TOTAL'],
]

function identificador(
  g: Geo,
  etiqueta: string,
  valor: unknown,
  negrita: PDFFont,
  normal: PDFFont,
): Trazo[] {
  const mostrado = vacio(valor) ? '-' : String(valor)
  return [
    texto(g, etiqueta, negrita, 6.2),
    textoLineas(g, partirEnCortes(mostrado, normal, 6, g.contenido), normal, 6),
  ]
}

function selloDe(archivo: Dte & { selloRecibido?: string | null }): string {
  if (archivo.selloRecibido) return archivo.selloRecibido
  const id = archivo.identificacion
  if (id.tipoContingencia || id.tipoOperacion === 2)
    return 'Pendiente (documento emitido en contingencia)'
  return 'Pendiente'
}

function paginar(trazos: Trazo[], continuar: () => Trazo, pdf: PDFDocument, normal: PDFFont): void {
  const paginas: Trazo[][] = []
  let actual: Trazo[] = []
  let usado = 0
  const cerrar = () => {
    if (actual.length) paginas.push(actual)
    actual = []
    usado = 0
  }
  for (const t of trazos) {
    if (t.alto <= 0) continue
    if (usado > 0 && usado + t.alto > TOPE_PAGINA) cerrar()
    if (actual.length === 0 && paginas.length > 0) {
      const h = continuar()
      actual.push(h)
      usado += h.alto
    }
    actual.push(t)
    usado += t.alto
  }
  cerrar()
  if (!paginas.length) paginas.push([espacio(40)])
  paginas.forEach((grupoPagina, i) => {
    const alto = grupoPagina.reduce((s, t) => s + t.alto, 0) + MARGEN_Y * 2 + 9
    const page = pdf.addPage([ANCHO_TICKET_PT, alto])
    let y = alto - MARGEN_Y
    for (const t of grupoPagina) {
      t.dibujar(page, y)
      y -= t.alto
    }
    const pie = `Página ${i + 1} de ${paginas.length}`
    const w = normal.widthOfTextAtSize(pie, 5.5)
    page.drawText(pie, {
      x: (ANCHO_TICKET_PT - w) / 2,
      y: 3.2,
      size: 5.5,
      font: normal,
      color: NEGRO,
    })
  })
}

/**
 * PDF de un ticket de 58 mm. Una página por tramo del rollo (unos 345 mm): el ancho es siempre 58 mm,
 * el contenido va centrado en `anchoImprimible` (48 mm por defecto) y el alto depende del contenido.
 * Un documento muy largo sale en varias páginas, cada una con su encabezado de continuación y el
 * pie «Página i de n»; el QR y las firmas quedan al final de la última.
 */
export async function generarTicketTermico(
  archivo: Dte & { selloRecibido?: string | null },
  opciones: OpcionesTicket = {},
): Promise<Uint8Array> {
  const g = geometria(opciones.anchoImprimible)
  const tipo = tipoDeDocumento(archivo)
  const id = archivo.identificacion
  const nombre = NOMBRES_DTE[tipo] ?? tipo
  const pdf = await PDFDocument.create()
  const normal = await pdf.embedFont(StandardFonts.Helvetica)
  const negrita = await pdf.embedFont(StandardFonts.HelveticaBold)
  pdf.setTitle(`${nombre} ${id.codigoGeneracion}`)
  pdf.setProducer(opciones.productor ?? 'Open Factura')

  const trazos: Trazo[] = []
  const add = (...t: Trazo[]) => trazos.push(...t)

  if (id.ambiente === '00') {
    add(aviso(g, ['DOCUMENTO DE PRUEBA', 'SIN VALIDEZ LEGAL'], negrita), espacio(4))
  }
  if (id.tipoContingencia || id.tipoOperacion === 2) {
    add(aviso(g, ['EMITIDO EN CONTINGENCIA'], negrita), espacio(4))
  }

  add(
    texto(g, 'DOCUMENTO TRIBUTARIO ELECTRÓNICO', negrita, 6.2, 'centro'),
    texto(g, nombre.toUpperCase(), negrita, 8, 'centro'),
    texto(g, `Ver. ${id.version}`, normal, 6, 'centro'),
    espacio(3),
  )

  const e = archivo.emisor ?? {}
  if (e.nombreComercial || e.nombre) {
    add(texto(g, String(e.nombreComercial ?? e.nombre), negrita, 7.4, 'centro'))
    if (e.nombreComercial && e.nombre && e.nombreComercial !== e.nombre) {
      add(texto(g, String(e.nombre), normal, 6.2, 'centro'))
    }
  }
  const actividad = e.descActividad as string | undefined
  if (actividad) add(texto(g, actividad, normal, 6, 'centro'))
  if (e.nit || e.numDocumento) add(fila(g, 'NIT', String(e.nit ?? e.numDocumento), normal))
  if (!vacio(e.nrc)) add(fila(g, 'NRC', String(e.nrc), normal))
  const dir = direccion(e.direccion)
  if (dir) add(texto(g, dir, normal, 6, 'centro'))
  const contacto = [e.telefono, e.correo].filter((v) => !vacio(v)).join(' · ')
  if (contacto) add(texto(g, contacto, normal, 6, 'centro'))

  add(espacio(2), regla(g))
  add(...identificador(g, 'Código de Generación', id.codigoGeneracion, negrita, normal))
  if (id.numeroControl !== undefined) {
    add(...identificador(g, 'Número de Control', id.numeroControl, negrita, normal))
  }
  add(...identificador(g, 'Sello de Recepción', selloDe(archivo), negrita, normal))
  if (id.tipoModelo) {
    const modelo = valorCatalogo('CAT-003', id.tipoModelo as number) ?? String(id.tipoModelo)
    add(fila(g, 'Modelo de Facturación', modelo, normal))
  }
  if (id.tipoOperacion) {
    const trans = valorCatalogo('CAT-004', id.tipoOperacion as number) ?? String(id.tipoOperacion)
    add(fila(g, 'Tipo de Transmisión', trans, normal))
  }
  const fecha = (id.fecEmi ?? id.fTransmision) as string | undefined
  const hora = (id.horEmi ?? id.hTransmision) as string | undefined
  add(fila(g, 'Fecha y hora de generación', [fecha, hora].filter(Boolean).join(' ') || '-', normal))

  // Sin receptor (consumidor final) no se imprime la sección, igual que el PDF de página.
  const r = archivo.receptor ?? archivo.sujetoExcluido ?? null
  if (r) {
    add(regla(g), texto(g, 'Receptor', negrita, 6.5))
    if (!vacio(r.nombre)) add(texto(g, String(r.nombre), negrita, 6.5))
    if (r.nit && !r.numDocumento) add(fila(g, 'NIT', String(r.nit), normal))
    else if (r.tipoDocumento || r.numDocumento) {
      add(
        fila(
          g,
          nombreDocumento(r.tipoDocumento) ?? 'Documento',
          vacio(r.numDocumento) ? '-' : String(r.numDocumento),
          normal,
        ),
      )
    }
    if (!vacio(r.nrc)) add(fila(g, 'NRC', String(r.nrc), normal))
  }

  const tercero = archivo.ventaTercero
  if (tercero) {
    add(regla(g), texto(g, 'Venta a cuenta de terceros', negrita, 6.5))
    if (tercero.nit) add(fila(g, 'NIT', String(tercero.nit), normal))
    if (tercero.nombre) add(texto(g, String(tercero.nombre), normal, 6.2))
  }
  const relacionados = (archivo.documentoRelacionado ?? []) as any[]
  if (relacionados.length) {
    add(regla(g), texto(g, 'Documentos relacionados', negrita, 6.5))
    for (const d of relacionados) {
      const linea = [
        NOMBRES_DTE[d.tipoDocumento as keyof typeof NOMBRES_DTE] ?? d.tipoDocumento,
        d.numeroDocumento ?? d.codigoGeneracion,
        d.fechaEmision,
      ]
        .filter((v) => !vacio(v))
        .join(' · ')
      add(texto(g, linea, normal, 6))
    }
  }

  const cuerpo = archivo.cuerpoDocumento ?? archivo.detalleDTE
  const items: any[] = Array.isArray(cuerpo) ? cuerpo : []
  if (items.length) {
    add(regla(g), texto(g, 'Detalle', negrita, 6.5), espacio(1))
    items.forEach((it, i) => add(itemTrazo(g, it, i, normal, negrita)))
  } else if (cuerpo && typeof cuerpo === 'object') {
    const pares: Array<[string, unknown]> = [
      ['Valor de las operaciones', cuerpo.valorOperaciones],
      ['IVA', cuerpo.iva],
      ['Comisión', cuerpo.comision],
      ['Valor líquido a pagar', cuerpo.liquidoApagar],
    ]
    const filas = pares.filter(([, v]) => typeof v === 'number')
    if (filas.length) {
      add(regla(g), texto(g, 'Liquidación', negrita, 6.5))
      for (const [et, v] of filas) add(fila(g, et, dinero(v), normal))
    }
  }

  const res = archivo.resumen ?? null
  if (res) {
    const banda = BANDA_TOTAL.find(([k]) => typeof res[k] === 'number')
    add(regla(g))
    for (const { clave, etiqueta, siempre, corta } of FILAS_RESUMEN) {
      if (clave === '@tributos') {
        for (const t of res.tributos ?? []) {
          add(fila(g, String(t.descripcion ?? t.codigo ?? 'Tributo'), dinero(t.valor), normal))
        }
        continue
      }
      if (banda && clave === banda[0]) continue
      const v = res[clave]
      if (typeof v !== 'number') continue
      if ((!siempre || OMITIR_EN_CERO.has(clave)) && v === 0) continue
      const resaltada = FINALES.has(clave)
      add(fila(g, corta ?? etiqueta, dinero(v), resaltada ? negrita : normal, resaltada ? 7 : TAM_MONTO))
    }
    if (banda) add(espacio(2), bandaTotal(g, banda[1], dinero(res[banda[0]]), negrita))
    if (res.totalLetras) add(espacio(2), texto(g, String(res.totalLetras), normal, 6, 'centro'))
    if (res.condicionOperacion) {
      const condicion =
        valorCatalogo('CAT-016', res.condicionOperacion) ?? String(res.condicionOperacion)
      add(fila(g, 'Condición de la operación', condicion, normal))
    }
    if (!vacio(res.observaciones)) add(texto(g, String(res.observaciones), normal, 6))
  }

  const ext = archivo.extension as Record<string, unknown> | null | undefined
  const nombreReceptor = typeof ext?.nombRecibe === 'string' ? ext.nombRecibe : null
  const nombreEmisor = typeof ext?.nombEntrega === 'string' ? ext.nombEntrega : null
  const pie: Trazo[] = [regla(g), espacio(2)]
  if (fecha && (id.ambiente === '00' || id.ambiente === '01')) {
    const url = urlConsultaPublica(id.ambiente, id.codigoGeneracion, fecha)
    const tamUrl = 4.8
    pie.push(
      codigoQr(g, url),
      textoLineas(g, partirEnCortes(url, normal, tamUrl, g.contenido), normal, tamUrl, 'centro'),
      espacio(2),
    )
  }
  pie.push(firmas(g, nombreReceptor, nombreEmisor, normal))
  add(grupo(pie))

  const continuar = () =>
    grupo([
      texto(g, nombre.toUpperCase(), negrita, 6.5, 'centro'),
      texto(g, String(id.numeroControl ?? id.codigoGeneracion), normal, 5.8, 'centro'),
      regla(g),
    ])
  paginar(trazos, continuar, pdf, normal)
  return pdf.save()
}
