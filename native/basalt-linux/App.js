import React, { useCallback, useEffect, useState } from 'react'
import {
  Linking,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'

function parseBridgeUrl(value) {
  const input = value.trim()
  const match = input.match(/^https?:\/\/([^/#]+)\/?#token=([^&\s]+)/i)
  if (!match) return null
  const secure = input.toLowerCase().startsWith('https:')
  return {
    token: decodeURIComponent(match[2]),
    origin: `${secure ? 'https' : 'http'}://${match[1]}`,
    wsUrl: `${secure ? 'wss' : 'ws'}://${match[1]}/ws`,
  }
}

function invokeGitGlobalConfigPath(bridge) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(bridge.wsUrl, null, {
      headers: { Origin: bridge.origin },
    })
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      try {
        socket.close()
      } catch {}
      fn(value)
    }
    const timeout = setTimeout(() => {
      finish(reject, new Error('Bridge request timed out'))
    }, 15000)
    socket.onopen = () => socket.send(JSON.stringify({ token: bridge.token }))
    socket.onerror = () => {
      clearTimeout(timeout)
      finish(reject, new Error('Could not connect to the Rust bridge'))
    }
    socket.onclose = event => {
      clearTimeout(timeout)
      finish(
        reject,
        new Error(
          event.code === 1008
            ? 'Bridge rejected the session token'
            : 'Bridge socket closed before the request completed'
        )
      )
    }
    socket.onmessage = event => {
      const data = JSON.parse(event.data)
      if (data.ready === true) {
        socket.send(
          JSON.stringify({
            id: 1,
            method: 'git_global_config_path',
          })
        )
        return
      }
      if (data.id === 1) {
        clearTimeout(timeout)
        if (data.error !== undefined) {
          finish(reject, new Error(data.error))
        } else {
          finish(resolve, data.result)
        }
      }
    }
  })
}

export default function App() {
  const [bridgeUrl, setBridgeUrl] = useState('')
  const [status, setStatus] = useState(
    'Paste the URL printed by desktop-rs serve'
  )
  const [configPath, setConfigPath] = useState(null)

  const connectWithUrl = useCallback(async value => {
    const bridge = parseBridgeUrl(value)
    if (!bridge) {
      setStatus('Expected a URL like http://127.0.0.1:PORT/#token=...')
      return
    }
    setStatus('Connecting to the Rust bridge…')
    setConfigPath(null)
    try {
      const result = await invokeGitGlobalConfigPath(bridge)
      setConfigPath(String(result))
      setStatus('Connected. Rust backend RPC completed.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
    }
  }, [])

  useEffect(() => {
    let active = true
    Linking.getInitialURL()
      .then(url => {
        if (!active || !url || !parseBridgeUrl(url)) return
        setBridgeUrl(url)
        connectWithUrl(url)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [connectWithUrl])

  const connect = useCallback(
    () => connectWithUrl(bridgeUrl),
    [bridgeUrl, connectWithUrl]
  )

  return (
    <View style={styles.root}>
      <View style={styles.content}>
        <Text style={styles.eyebrow}>Experimental Basalt/GTK shell</Text>
        <Text style={styles.title}>GitHub Desktop Rust</Text>
        <Text style={styles.description}>
          Native Linux prototype using React Native widgets. The production
          Tao/Wry WebView remains the supported desktop shell.
        </Text>
        <View style={styles.card}>
          <Text style={styles.label}>Rust bridge URL</Text>
          <TextInput
            value={bridgeUrl}
            onChangeText={setBridgeUrl}
            placeholder="http://127.0.0.1:PORT/#token=..."
            placeholderTextColor="#768390"
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.input}
          />
          <Pressable
            accessibilityRole="button"
            onPress={connect}
            style={styles.button}
          >
            <Text style={styles.buttonText}>Test backend connection</Text>
          </Pressable>
          <Text style={styles.status}>{status}</Text>
          {configPath ? (
            <Text style={styles.result}>Global git config: {configPath}</Text>
          ) : null}
        </View>
        <Text style={styles.note}>
          Start the backend with `desktop-rs serve --empty`, paste its printed
          authenticated URL, then verify that this native shell can complete a
          typed Rust RPC without using a browser engine.
        </Text>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#0d1117' },
  content: { padding: 32 },
  eyebrow: {
    color: '#58a6ff',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 16,
  },
  title: {
    color: '#f0f6fc',
    fontSize: 32,
    fontWeight: '700',
    marginBottom: 12,
  },
  description: {
    color: '#adbac7',
    fontSize: 16,
    lineHeight: 23,
    marginBottom: 20,
  },
  card: {
    backgroundColor: '#161b22',
    borderColor: '#30363d',
    borderRadius: 10,
    borderWidth: 1,
    padding: 18,
  },
  label: {
    color: '#f0f6fc',
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 8,
  },
  input: {
    backgroundColor: '#0d1117',
    borderColor: '#30363d',
    borderRadius: 6,
    borderWidth: 1,
    color: '#f0f6fc',
    fontSize: 14,
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginBottom: 12,
  },
  button: {
    alignItems: 'center',
    backgroundColor: '#238636',
    borderRadius: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginBottom: 12,
  },
  buttonText: { color: '#ffffff', fontSize: 14, fontWeight: '700' },
  status: { color: '#adbac7', fontSize: 14, lineHeight: 20 },
  result: { color: '#3fb950', fontSize: 13 },
  note: { color: '#768390', fontSize: 13, lineHeight: 19 },
})
