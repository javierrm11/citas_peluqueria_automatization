require('dotenv').config()
const { iniciarRecordatorios } = require('./src/bot/recordatorios')
iniciarRecordatorios()
const express = require('express')
const app = express()
// Guardamos el cuerpo original para verificar la firma de Meta en el webhook
app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf }
}))

// Rutas
const webhook = require('./src/webhook')
app.use('/webhook', webhook)

const PORT = process.env.PORT || 3000
app.listen(PORT, () => console.log(`🚀 Servidor corriendo en puerto ${PORT}`))