import { inflateSync } from 'node:zlib'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { describe, expect, it } from 'vitest'
import {
  construirCreditoFiscal,
  construirExportacion,
  construirFactura,
  construirNotaCredito,
  construirRetencion,
  construirSujetoExcluido,
  urlConsultaPublica,
  type Dte,
} from '../src'
import { ANCHO_TICKET_PT, generarPdfDte, generarTicketTermico } from '../src/pdf'
import { FILAS_RESUMEN } from '../src/pdf/comun'
import { contribuyente, ctx, emisor } from './fixtures'

const A4_ANCHO = 595.28

/** pdf-lib escribe el texto de Helvetica como cadenas hexadecimales (`<...>` Tj). */
function flujos(bytes: Uint8Array): string[] {
  const crudo = Buffer.from(bytes)
  const latin = crudo.toString('latin1')
  const salida: string[] = []
  for (const marca of latin.matchAll(/stream\r?\n/g)) {
    const inicio = (marca.index ?? 0) + marca[0].length
    const fin = latin.indexOf('endstream', inicio)
    if (fin < 0) continue
    // pdf-lib escribe `stream\n<datos>\nendstream`: se quita sólo ese salto, no un byte de los datos.
    const datos = crudo.subarray(inicio, crudo[fin - 1] === 0x0a ? fin - 1 : fin)
    try {
      salida.push(inflateSync(datos).toString('latin1'))
    } catch {
      // Metadatos u otros flujos que no van comprimidos.
    }
  }
  return salida
}

function hexAWinAnsi(hex: string): string {
  let out = ''
  for (let i = 0; i < hex.length; i += 2) out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16))
  return out
}

function cadenasPdf(bytes: Uint8Array): string[] {
  const cadenas: string[] = []
  for (const flujo of flujos(bytes)) {
    if (!flujo.includes(' Tj')) continue
    for (const m of flujo.matchAll(/<([0-9A-Fa-f]+)>/g)) cadenas.push(hexAWinAnsi(m[1]!))
  }
  return cadenas
}

const textoDe = (bytes: Uint8Array) => cadenasPdf(bytes).join('\n')

/** Rectángulos rellenos. El QR se dibuja como muchos de ellos. */
const rectangulos = (bytes: Uint8Array) =>
  flujos(bytes).reduce((n, flujo) => n + (flujo.match(/\nh\nf\n/g)?.length ?? 0), 0)

const PT_POR_MM = 72 / 25.4
/** «…» en WinAnsi, tal como lo lee `cadenasPdf`. */
const PUNTOS = '\x85'

/** Texto dibujado: posición, tamaño y ancho real con las métricas de Helvetica. */
async function textosConPosicion(bytes: Uint8Array) {
  const doc = await PDFDocument.create()
  const fuentes = {
    Helvetica: await doc.embedFont(StandardFonts.Helvetica),
    'Helvetica-Bold': await doc.embedFont(StandardFonts.HelveticaBold),
  }
  const salida: Array<{ texto: string; x: number; tam: number; ancho: number }> = []
  const re =
    /\/(Helvetica(?:-Bold)?)-\d+ ([\d.]+) Tf[\s\S]*?1 0 0 1 ([\d.-]+) ([\d.-]+) Tm\s*<([0-9A-Fa-f]+)> Tj/g
  for (const flujo of flujos(bytes)) {
    for (const m of flujo.matchAll(re)) {
      const texto = hexAWinAnsi(m[5]!)
      const tam = Number(m[2])
      const fuente = fuentes[m[1] as keyof typeof fuentes]
      salida.push({ texto, x: Number(m[3]), tam, ancho: fuente.widthOfTextAtSize(texto, tam) })
    }
  }
  return salida
}

/** Rectángulos rellenos (bandas, avisos y módulos del QR): [x0, x1]. */
function extensionesRectangulos(bytes: Uint8Array): Array<[number, number]> {
  const re =
    /1 0 0 1 ([\d.]+) [\d.]+ cm\n1 0 0 1 0 0 cm\n1 0 0 1 0 0 cm\n0 0 m\n0 [\d.]+ l\n([\d.]+) [\d.]+ l/g
  return flujos(bytes).flatMap((flujo) =>
    [...flujo.matchAll(re)].map((m) => [Number(m[1]), Number(m[1]) + Number(m[2])] as [number, number]),
  )
}

const factura = (extra: Parameters<typeof ctx>[1] = {}) =>
  construirFactura(ctx(1, extra), {
    receptor: { tipoDocumento: '13', numDocumento: '01234567-8', nombre: 'Juan Pérez' },
    items: [
      { descripcion: 'Café molido 340 g', cantidad: 2, precioUni: 4.25 },
      { descripcion: 'Pan dulce', cantidad: 3, precioUni: 0.75 },
    ],
  })

describe('ticket térmico de 58 mm', () => {
  it('es un rollo de 58 mm en blanco y negro, con identificadores, QR y firmas', async () => {
    const dte = factura()
    const sello = '2026SELLOFICTICIO00000000000000000000'
    const bytes = await generarTicketTermico({ ...dte, selloRecibido: sello })
    const doc = await PDFDocument.load(bytes, { updateMetadata: false })
    expect(doc.getPageCount()).toBe(1)
    expect(doc.getProducer()).toBe('Open Factura')
    const pagina = doc.getPage(0)
    expect(pagina.getWidth()).toBeCloseTo(ANCHO_TICKET_PT, 2)
    expect(pagina.getWidth()).toBeLessThan(A4_ANCHO / 2)
    expect(pagina.getHeight()).toBeGreaterThan(pagina.getWidth())
    expect(pagina.getHeight()).toBeLessThan(900)

    const texto = textoDe(bytes)
    const id = dte.identificacion
    expect(texto).toContain('DOCUMENTO DE PRUEBA')
    expect(texto).toContain('SIN VALIDEZ LEGAL')
    expect(texto).toContain('FACTURA')
    expect(texto).toContain(id.codigoGeneracion)
    expect(texto).toContain(id.numeroControl!)
    expect(texto).toContain(sello)
    expect(texto).toContain('Código de Generación')
    expect(texto).toContain('Número de Control')
    expect(texto).toContain('Sello de Recepción')
    expect(texto).toContain('Juan Pérez')
    expect(texto).toContain('DUI')
    expect(texto).toContain('Café molido 340 g')
    expect(texto).toContain('Pan dulce')
    expect(texto).toContain(`$${dte.resumen.totalPagar.toFixed(2)}`)
    expect(texto).toContain(dte.resumen.totalLetras)
    expect(texto).toContain('Firma del receptor')
    expect(texto).toContain('Firma del emisor')
    // La URL cabe en varias líneas del rollo; al unirlas es la de consulta pública.
    expect(texto.replaceAll('\n', '')).toContain(
      urlConsultaPublica(id.ambiente, id.codigoGeneracion, id.fecEmi!),
    )
    // El QR se dibuja módulo a módulo, no como imagen.
    expect(rectangulos(bytes)).toBeGreaterThan(80)
  })

  it('respeta el productor y no inventa un receptor ausente', async () => {
    const dte = construirFactura(ctx(), {
      items: [{ descripcion: 'Servicio de consultoría', cantidad: 1, precioUni: 113, tipoItem: 2 }],
    })
    const bytes = await generarTicketTermico(
      { ...dte, selloRecibido: 'SELLO' },
      { productor: 'Mi Plataforma' },
    )
    expect((await PDFDocument.load(bytes, { updateMetadata: false })).getProducer()).toBe('Mi Plataforma')
    const cadenas = cadenasPdf(bytes)
    expect(cadenas).not.toContain('Receptor')
    expect(cadenas).not.toContain('-')
    expect(cadenas.join('\n')).not.toContain('Consumidor')
    expect(cadenas.join('\n')).not.toContain('Juan')
    expect(cadenas).toContain('Firma del receptor')
  })

  it('en contingencia no imprime un sello que no existe', async () => {
    const dte = construirFactura(ctx(1, { contingencia: { tipo: 1 } }), {
      items: [{ descripcion: 'Agua', cantidad: 1, precioUni: 0.5 }],
    })
    const texto = textoDe(await generarTicketTermico(dte))
    expect(texto).toContain('EMITIDO EN CONTINGENCIA')
    expect(texto).toContain('Pendiente (documento emitido en contingencia)')
    expect(texto).toContain('Transmisión por contingencia')
    expect(texto).not.toMatch(/Sello de Recepción\n[0-9A-F]{20,}/)
  })

  it('en producción no marca el documento como prueba y el QR usa ambiente 01', async () => {
    const dte = construirFactura(ctx(1, { ambiente: '01' }), {
      items: [{ descripcion: 'Agua', cantidad: 1, precioUni: 0.5 }],
    })
    const texto = textoDe(await generarTicketTermico({ ...dte, selloRecibido: 'SELLOPROD' }))
    expect(texto).not.toContain('SIN VALIDEZ LEGAL')
    expect(texto).toContain('ambiente=01')
    expect(texto).toContain('SELLOPROD')
  })

  it('muestra los montos del JSON y no recalcula la línea ni el total', async () => {
    const dte = factura()
    dte.cuerpoDocumento[0].cantidad = 2
    dte.cuerpoDocumento[0].precioUni = 9.99
    dte.cuerpoDocumento[0].ventaGravada = 7.77
    dte.resumen.totalPagar = 1.23
    const texto = textoDe(await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' }))
    expect(texto).toContain('$7.77')
    expect(texto).toContain('$1.23')
    expect(texto).not.toContain('$19.98')
  })

  it('pone el nombre de quien firma cuando la extensión lo trae', async () => {
    const dte = factura() as Dte
    dte.extension = {
      nombEntrega: 'Ana Emisora',
      docuEntrega: '11111111-1',
      nombRecibe: 'Luis Receptor',
      docuRecibe: '22222222-2',
    }
    const texto = textoDe(await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' }))
    expect(texto).toContain('Ana Emisora')
    expect(texto).toContain('Luis Receptor')
  })

  it('en el CCF el tributo va antes del monto total y en la factura el IVA es totalIva', async () => {
    const ccf = construirCreditoFiscal(ctx(), {
      receptor: contribuyente,
      items: [{ descripcion: 'Servicio', cantidad: 1, precioUni: 42.5 }],
    })
    const textoCcf = textoDe(await generarTicketTermico({ ...ccf, selloRecibido: 'SELLOCCF' }))
    const iva = textoCcf.indexOf('Impuesto al Valor Agregado 13%')
    const sub = textoCcf.indexOf('Sub-Total')
    const monto = textoCcf.indexOf('Monto total de la operación')
    expect(iva).toBeGreaterThan(-1)
    expect(sub).toBeGreaterThan(iva)
    expect(monto).toBeGreaterThan(iva)
    expect(textoCcf).toContain('$5.53')
    expect(textoCcf).toContain('$42.50')
    expect(textoCcf).toContain('$48.03')

    const fe = construirFactura(ctx(), {
      items: [{ descripcion: 'Servicio', cantidad: 1, precioUni: 113, tipoItem: 2 }],
    })
    const textoFe = textoDe(await generarTicketTermico({ ...fe, selloRecibido: 'SELLOFE' }))
    const ivaFe = textoFe.indexOf('IVA 13%')
    const montoFe = textoFe.indexOf('Monto total de la operación')
    expect(ivaFe).toBeGreaterThan(-1)
    expect(montoFe).toBeGreaterThan(ivaFe)
    expect(textoFe).toContain(`$${Number(fe.resumen.totalIva).toFixed(2)}`)
    expect(textoFe).not.toContain('Impuesto al Valor Agregado 13%')
  })

  it('parte la URL de consulta en los separadores y no corta un segmento del código de generación', async () => {
    const codigo = '814500A0-F8D1-4C40-9E19-20F4DC79F875'
    const dte = construirFactura(ctx(1, { codigoGeneracion: codigo }), {
      items: [{ descripcion: 'Agua', cantidad: 1, precioUni: 1 }],
    })
    const bytes = await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' })
    const cadenas = cadenasPdf(bytes)
    const url = urlConsultaPublica('00', codigo, dte.identificacion.fecEmi!)
    const inicio = cadenas.findIndex((c) => c.startsWith('https://'))
    expect(inicio).toBeGreaterThanOrEqual(0)
    let armada = ''
    const trozos: string[] = []
    for (let i = inicio; armada.length < url.length; i++) {
      trozos.push(cadenas[i]!)
      armada += cadenas[i]
    }
    expect(armada).toBe(url)
    for (const segmento of codigo.split('-')) {
      expect(trozos.some((t) => t.includes(segmento))).toBe(true)
    }
    expect(rectangulos(bytes)).toBeGreaterThan(80)
  })

  it('parte el rollo en varias páginas del mismo ancho cuando hay muchos ítems', async () => {
    const dte = construirFactura(ctx(), {
      items: Array.from({ length: 90 }, (_, i) => ({
        descripcion: `Ítem de prueba ${i + 1}`,
        cantidad: 1,
        precioUni: 1,
      })),
    })
    const bytes = await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' })
    const doc = await PDFDocument.load(bytes, { updateMetadata: false })
    expect(doc.getPageCount()).toBeGreaterThan(1)
    for (const pagina of doc.getPages()) expect(pagina.getWidth()).toBeCloseTo(ANCHO_TICKET_PT, 2)
    expect(textoDe(bytes)).toContain('Firma del receptor')
    expect(textoDe(bytes)).toContain(`Página ${doc.getPageCount()} de ${doc.getPageCount()}`)
  })

  const relacionado = {
    tipoDocumento: '03',
    tipoGeneracion: 2 as const,
    numeroDocumento: 'AC54E9DB-79C5-42CE-B430-EC552C97EFBA',
    fechaEmision: '2026-05-13',
  }

  const exportacion = () =>
    construirExportacion(ctx(), {
      receptor: {
        nombre: 'ACME Inc.',
        tipoDocumento: '37',
        numDocumento: 'US-123456',
        codPais: 'US',
        complemento: '1 Main St, Austin TX',
        tipoPersona: 2,
        descActividad: 'Software',
      },
      tipoItemExpor: 1,
      recintoFiscal: '01',
      tipoRegimen: 'EX-1',
      regimen: '1000.000',
      codIncoterms: '01',
      items: [{ descripcion: 'Café oro', cantidad: 100, precioUni: 3.5, uniMedida: 36 }],
      flete: 50,
      seguro: 10,
    })

  it('en la exportación el seguro y el flete salen y los totales cuadran', async () => {
    const dte = exportacion()
    const r = dte.resumen
    expect(r.totalGravada + r.seguro + r.flete).toBe(r.montoTotalOperacion)
    const texto = textoDe(await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' }))
    expect(texto).toMatch(/Seguro\n\$10\.00/)
    expect(texto).toMatch(/Flete\n\$50\.00/)
    expect(texto).toContain('$350.00')
    expect(texto).toContain('$410.00')
    expect(texto).toContain('TOTAL A PAGAR')
  })

  it('el ticket y la página imprimen los mismos montos del resumen', async () => {
    const nc = construirNotaCredito(ctx(), {
      receptor: contribuyente,
      documentosRelacionados: [relacionado],
      items: [
        { descripcion: 'Jeans', codigo: '0056D', cantidad: 5, precioUni: 21, descuento: 15 },
        { descripcion: 'Pagos no afectos', cantidad: 1, precioUni: 0, noGravado: -5 },
      ],
      retencionIva: true,
    })
    for (const dte of [exportacion(), nc]) {
      const archivo = { ...dte, selloRecibido: 'SELLO' }
      const ticket = textoDe(await generarTicketTermico(archivo))
      const pagina = textoDe(await generarPdfDte(archivo))
      for (const { clave } of FILAS_RESUMEN) {
        const v = (dte.resumen as Record<string, unknown>)[clave]
        if (typeof v !== 'number' || v === 0) continue
        const monto = `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2 })}`
        expect(pagina, `página ${clave}`).toContain(monto)
        expect(ticket, `ticket ${clave}`).toContain(monto)
      }
    }
  })

  it('nota de crédito: tributo, retención, ajuste negativo con signo delante y documento relacionado', async () => {
    const nc = construirNotaCredito(ctx(), {
      receptor: contribuyente,
      documentosRelacionados: [relacionado],
      items: [
        { descripcion: 'Jeans', codigo: '0056D', cantidad: 5, precioUni: 21, descuento: 15 },
        { descripcion: 'Pagos no afectos', cantidad: 1, precioUni: 0, noGravado: -5 },
      ],
      retencionIva: true,
    })
    const texto = textoDe(await generarTicketTermico({ ...nc, selloRecibido: 'SELLO' }))
    expect(texto).toContain('NOTA DE CRÉDITO')
    expect(texto).toContain('Documentos relacionados')
    expect(texto).toContain(relacionado.numeroDocumento)
    expect(texto).toContain('Impuesto al Valor Agregado 13%')
    expect(texto).toContain('$11.70')
    expect(texto).toContain('IVA retenido')
    expect(texto).toContain('$0.90')
    expect(texto).toContain('-$5.00')
    expect(texto).not.toContain('$-5.00')
    expect(texto).toContain('$95.80')
  })

  it('factura de sujeto excluido: compra, retención de renta y total', async () => {
    const fse = construirSujetoExcluido(ctx(), {
      sujetoExcluido: {
        tipoDocumento: '13',
        numDocumento: '01234567-8',
        nombre: 'María López',
        direccion: emisor.direccion,
      },
      items: [{ descripcion: 'Servicio de jardinería', cantidad: 1, precioUni: 200, tipoItem: 2 }],
      retencionRenta: true,
    })
    const texto = textoDe(await generarTicketTermico({ ...fse, selloRecibido: 'SELLO' }))
    expect(texto).toContain('FACTURA DE SUJETO EXCLUIDO')
    expect(texto).toContain('María López')
    expect(texto).toContain('Retención renta')
    expect(texto).toContain('$20.00')
    expect(texto).toContain('$180.00')
    expect(texto).toContain('TOTAL A PAGAR')
  })

  it('comprobante de retención: el total de IVA retenido es el total resaltado', async () => {
    const cr = construirRetencion(ctx(), {
      receptor: contribuyente,
      items: [
        {
          tipoDte: '03',
          tipoGeneracion: 2,
          numeroDocumento: 'AC54E9DB-79C5-42CE-B430-EC552C97EFBA',
          fechaEmision: '2026-11-01',
          montoSujetoGrav: 1000,
          codigoRetencionMH: '22',
          descripcion: 'Retención 1%',
        },
      ],
    })
    const texto = textoDe(await generarTicketTermico({ ...cr, selloRecibido: 'SELLO' }))
    expect(texto).toContain('TOTAL IVA RETENIDO')
    expect(texto).toContain('$10.00')
    expect(texto).toContain('$1,000.00')
  })

  it('una descripción larga se parte hasta en 3 líneas, sin «…», y conserva la línea del monto', async () => {
    const descripcion =
      'Café molido 340 g, tostado medio, origen Apaneca, bolsa sellada al vacío con válvula'
    const dte = construirFactura(ctx(), {
      items: [{ descripcion, cantidad: 2, precioUni: 4.25 }],
    })
    const cadenas = cadenasPdf(await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' }))
    const inicio = cadenas.findIndex((c) => c.startsWith('1. Café'))
    expect(inicio).toBeGreaterThanOrEqual(0)
    const lineas = cadenas.slice(inicio, inicio + 3)
    expect(lineas.join(' ')).toBe(`1. ${descripcion}`)
    expect(lineas.join('')).not.toContain(PUNTOS)
    expect(cadenas.slice(inicio + 3).join('\n')).toContain('$8.50')

    const enorme = construirFactura(ctx(), {
      items: [{ descripcion: `${descripcion}, ${descripcion}, ${descripcion}`, cantidad: 1, precioUni: 1 }],
    })
    const largo = cadenasPdf(await generarTicketTermico({ ...enorme, selloRecibido: 'SELLO' }))
    expect(largo.filter((c) => c.endsWith(PUNTOS))).toHaveLength(1)
  })

  it('ítems y montos van a 6.5 pt o más', async () => {
    const dte = construirFactura(ctx(), {
      items: [{ descripcion: 'Pan dulce', cantidad: 3, precioUni: 0.75 }],
    })
    const textos = await textosConPosicion(
      await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' }),
    )
    for (const buscado of ['2. Pan', '1. Pan dulce', '$2.25', '$0.75', 'Sub-Total']) {
      const t = textos.find((x) => x.texto.includes(buscado))
      if (t) expect(t.tam, buscado).toBeGreaterThanOrEqual(6.5)
    }
    expect(textos.find((x) => x.texto === '1. Pan dulce')!.tam).toBeGreaterThanOrEqual(6.5)
    expect(textos.find((x) => x.texto === '$2.25')!.tam).toBeGreaterThanOrEqual(6.5)
    expect(textos.find((x) => x.texto === 'Sub-Total')!.tam).toBeGreaterThanOrEqual(6.5)
  })

  it('rotula el monto único de un ítem exento o no sujeto', async () => {
    const dte = construirFactura(ctx(), {
      items: [
        { descripcion: 'Medicina', cantidad: 1, precioUni: 10, tipoVenta: 'exenta' },
        { descripcion: 'Donativo', cantidad: 1, precioUni: 3, tipoVenta: 'noSujeta' },
        { descripcion: 'Pan', cantidad: 1, precioUni: 2 },
      ],
    })
    const cadenas = cadenasPdf(await generarTicketTermico({ ...dte, selloRecibido: 'SELLO' }))
    expect(cadenas).toContain('Exenta $10.00')
    expect(cadenas).toContain('No suj. $3.00')
    expect(cadenas).toContain('$2.00')
  })

  it('el contenido queda dentro de 48 mm centrados y el ancho se puede subir hasta 54 mm', async () => {
    const dte = factura()
    dte.cuerpoDocumento[0].descripcion = 'Café molido 340 g, tostado medio, origen Apaneca, bolsa al vacío'
    const ccf = construirCreditoFiscal(ctx(), {
      receptor: contribuyente,
      items: [{ descripcion: 'Servicio', cantidad: 1, precioUni: 42.5 }],
    })
    for (const [mm, opciones] of [
      [48, {}],
      [54, { anchoImprimible: 54 }],
      [40, { anchoImprimible: 40 }],
    ] as const) {
      const contenido = mm * PT_POR_MM
      const izq = (ANCHO_TICKET_PT - contenido) / 2
      for (const d of [dte, ccf, exportacion()]) {
        const bytes = await generarTicketTermico({ ...d, selloRecibido: 'S'.repeat(37) }, opciones)
        for (const t of await textosConPosicion(bytes)) {
          expect(t.x, t.texto).toBeGreaterThanOrEqual(izq - 0.01)
          expect(t.x + t.ancho, t.texto).toBeLessThanOrEqual(izq + contenido + 0.01)
        }
        for (const [x0, x1] of extensionesRectangulos(bytes)) {
          expect(x0).toBeGreaterThanOrEqual(izq - 0.01)
          expect(x1).toBeLessThanOrEqual(izq + contenido + 0.2)
        }
      }
    }
    // Con el valor por defecto el margen es de 5 mm a cada lado.
    const porDefecto = await textosConPosicion(await generarTicketTermico({ ...dte, selloRecibido: 'S' }))
    expect(Math.min(...porDefecto.map((t) => t.x))).toBeGreaterThanOrEqual(5 * PT_POR_MM - 0.01)
  })

  it('rechaza un ancho imprimible fuera de 30 a 54 mm', async () => {
    const dte = factura()
    for (const anchoImprimible of [20, 58, Number.NaN]) {
      await expect(generarTicketTermico(dte, { anchoImprimible })).rejects.toThrow(RangeError)
    }
  })
})
