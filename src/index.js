require('dotenv').config()

const { Telegraf } = require('telegraf')
const { message } = require('telegraf/filters')
const Anthropic = require('@anthropic-ai/sdk').default
const { createClient } = require('@supabase/supabase-js')
const axios = require('axios')

// ==================== CONFIG ====================
const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN)
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
)

const userStates = new Map()

// ==================== TIPOS Y SUBTIPOS ====================
const MOVEMENT_TYPES = {
  ingresos: '💰 Ingresos',
  gastos: '💸 Gastos',
  ctas_cobrar: '📊 Ctas por Cobrar',
  ctas_pagar: '📌 Ctas por Pagar',
  caja_chica: '💼 Caja Chica',
  detracciones: '🔄 Detracciones',
  deudas_escuela: '🎓 Deudas Escuela'
}

const SUBTYPES_BY_TYPE = {
  gastos: [
    'Sueldos y Nómina',
    'Servicios',
    'Alquileres y Ocupación',
    'Movilidad y Transporte',
    'Proveedores y Suministros',
    'Profesionales Externos',
    'Impuestos y Contribuciones',
    'Viáticos y Representación',
    'Otros Gastos Operativos',
    'Plataformas Digitales'
  ]
}

// ==================== FUNCIONES ====================

async function processImageWithClaude(fileBuffer) {
  const base64 = fileBuffer.toString('base64')

  const messageResponse = await anthropic.messages.create({
    model: 'claude-3-5-sonnet-20241022',
    max_tokens: 1024,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/jpeg',
              data: base64
            }
          },
          {
            type: 'text',
            text: `Extrae SOLO la siguiente información del documento/factura en formato JSON:
            {
              "fecha": "YYYY-MM-DD",
              "monto_bruto": número,
              "igv": número,
              "monto_neto": número
            }
            Si no encuentras IGV, usa 0. Responde SOLO con el JSON.`
          }
        ]
      }
    ]
  })

  const content = messageResponse.content[0]
  if (content.type !== 'text') throw new Error('Invalid response type')

  const jsonMatch = content.text.match(/\{[\s\S]*\}/)
  if (!jsonMatch) throw new Error('Could not extract JSON')

  return JSON.parse(jsonMatch[0])
}

async function saveToSupabase(userId, movement) {
  const { data, error } = await supabase
    .from('movements')
    .insert([
      {
        usuario_email: `telegram_${userId}`,
        ...movement
      }
    ])
    .select()

  if (error) throw error
  return data
}

// ==================== HANDLERS ====================

bot.command('start', async (ctx) => {
  const userId = ctx.from.id
  userStates.set(userId, { userId })

  await ctx.reply(
    '👋 ¡Bienvenido a Movimientos Bancarios Bot!\n\n' +
    'Envía una foto o PDF de tu factura/comprobante para registrar un movimiento.\n\n' +
    'Ej: Foto de factura de sueldo, transferencia, etc.'
  )
})

bot.on(message('photo'), async (ctx) => {
  const userId = ctx.from.id
  const state = userStates.get(userId) || { userId }

  try {
    await ctx.reply('⏳ Procesando documento...')

    const fileId = ctx.message.photo[ctx.message.photo.length - 1].file_id
    const file = await ctx.telegram.getFile(fileId)
    const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`
    const response = await axios.get(fileUrl, { responseType: 'arraybuffer' })
    const buffer = Buffer.from(response.data)

    const extractedData = await processImageWithClaude(buffer)

    state.extractedData = extractedData
    state.fileId = fileId
    userStates.set(userId, state)

    await ctx.reply(
      `📋 *Datos Extraídos:*\n\n` +
      `📅 Fecha: ${extractedData.fecha}\n` +
      `💵 Bruto: S/. ${extractedData.monto_bruto.toFixed(2)}\n` +
      `📊 IGV: S/. ${extractedData.igv.toFixed(2)}\n` +
      `💰 Neto: S/. ${extractedData.monto_neto.toFixed(2)}\n\n` +
      `¿Cuál es el tipo de movimiento?`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: Object.entries(MOVEMENT_TYPES).map(([key, label]) => [
            { text: label, callback_data: `type_${key}` }
          ])
        }
      }
    )
  } catch (error) {
    console.error('Error:', error)
    await ctx.reply('❌ Error al procesar. Intenta de nuevo.')
  }
})

bot.action(/^type_(.+)$/, async (ctx) => {
  const userId = ctx.from.id
  const type = ctx.match[1]
  const state = userStates.get(userId)

  state.type = type
  userStates.set(userId, state)

  if (SUBTYPES_BY_TYPE[type]) {
    await ctx.editMessageText(
      `✅ Tipo: ${MOVEMENT_TYPES[type]}\n\n¿Cuál es el subtipo?`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: SUBTYPES_BY_TYPE[type].map(subtype => [
            { text: subtype, callback_data: `subtype_${subtype}` }
          ])
        }
      }
    )
  } else {
    state.subtype = 'N/A'
    userStates.set(userId, state)
    await ctx.editMessageText(
      `✅ Tipo: ${MOVEMENT_TYPES[type]}\n\n📝 Escribe una descripción breve:`,
      { parse_mode: 'Markdown' }
    )
  }
})

bot.action(/^subtype_(.+)$/, async (ctx) => {
  const userId = ctx.from.id
  const subtype = ctx.match[1]
  const state = userStates.get(userId)

  state.subtype = subtype
  userStates.set(userId, state)

  await ctx.editMessageText(
    `✅ Subtipo: ${subtype}\n\n📝 Escribe una descripción breve:`,
    { parse_mode: 'Markdown' }
  )
})

bot.on(message('text'), async (ctx) => {
  const userId = ctx.from.id
  const state = userStates.get(userId)

  if (!state || !state.extractedData || !state.type) {
    await ctx.reply('Por favor, primero envía un documento.')
    return
  }

  const description = ctx.message.text
  state.description = description
  userStates.set(userId, state)

  const movement = {
    tipo: state.type,
    subtipo: state.subtype,
    fecha: state.extractedData.fecha,
    monto_bruto: state.extractedData.monto_bruto,
    igv: state.extractedData.igv,
    monto_neto: state.extractedData.monto_neto,
    descripcion: description,
    nombre_archivo: `${state.type}_${Date.now()}`
  }

  await ctx.reply(
    `📋 *Resumen:*\n\n` +
    `Tipo: ${MOVEMENT_TYPES[state.type]}\n` +
    `Subtipo: ${state.subtype}\n` +
    `Fecha: ${movement.fecha}\n` +
    `Monto Neto: S/. ${movement.monto_neto.toFixed(2)}\n\n` +
    `¿Confirmas?`,
    {
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Confirmar', callback_data: 'confirm_yes' },
            { text: '❌ Cancelar', callback_data: 'confirm_no' }
          ]
        ]
      }
    }
  )

  state.movementData = movement
  userStates.set(userId, state)
})

bot.action('confirm_yes', async (ctx) => {
  const userId = ctx.from.id
  const state = userStates.get(userId)

  try {
    await ctx.editMessageText('💾 Guardando...')

    const movement = state.movementData
    await saveToSupabase(userId, movement)

    await ctx.editMessageText(
      `✅ *¡Registrado!*\n\n` +
      `Tipo: ${movement.tipo}\n` +
      `Monto: S/. ${movement.monto_neto.toFixed(2)}\n\n` +
      `Guardado en Supabase ✓`,
      { parse_mode: 'Markdown' }
    )

    userStates.delete(userId)

    await ctx.reply('¿Registrar otro? Envía una nueva foto.')
  } catch (error) {
    console.error('Error:', error)
    await ctx.reply('❌ Error al guardar.')
  }
})

bot.action('confirm_no', async (ctx) => {
  const userId = ctx.from.id
  userStates.delete(userId)
  await ctx.editMessageText('❌ Cancelado.')
})

// ==================== START ====================
bot.launch()
console.log('🤖 Bot iniciado correctamente')

process.once('SIGINT', () => bot.stop('SIGINT'))
process.once('SIGTERM', () => bot.stop('SIGTERM'))