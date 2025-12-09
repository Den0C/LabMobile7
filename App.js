import React, { useState, useEffect, useMemo } from 'react';
import { StyleSheet, Text, View, TouchableOpacity, ScrollView, Alert, Dimensions, SafeAreaView, Switch, LogBox } from 'react-native';
import * as SQLite from 'expo-sqlite';
import { LineChart } from 'react-native-chart-kit';
import { ref, push, onValue, update, set } from 'firebase/database';
// Імпортуємо тільки базу (без Auth)
import { database as rtdb } from './firebaseConfig';

// Ігноруємо системні попередження для чистоти демо
LogBox.ignoreLogs(['Method writeAsStringAsync', 'VirtualLog', 'SafeAreaView', 'defaultProps']);

const SCREEN_WIDTH = Dimensions.get('window').width;
const LIBRARY_ID = "library_hall_19"; // Унікальний ID нашої системи

export default function App() {
  // --- СТАН СИСТЕМИ ---
  const [db, setDb] = useState(null);
  const [isOnline, setIsOnline] = useState(false);

  // Сенсори
  const [temp, setTemp] = useState(20.0);
  const [humidity, setHumidity] = useState(50.0);
  const [history, setHistory] = useState([]); // Історія для графіків

  // Виконавчі пристрої
  const [acState, setAcState] = useState(false); // Кондиціонер (On/Off)
  const [humidifierState, setHumidifierState] = useState(0); // Зволожувач (0=Off, 1=Low, 2=High)
  
  // Налаштування Автоматики (Пороги з варіанту)
  const [automationEnabled, setAutomationEnabled] = useState(true);
  const [tempThreshold, setTempThreshold] = useState(22.0); 
  const [humMin, setHumMin] = useState(45.0); 
  const [humMax, setHumMax] = useState(55.0); 

  // Статистика
  const [stats, setStats] = useState({ avgT: 0, avgH: 0, count: 0 });

  // --- 1. ІНІЦІАЛІЗАЦІЯ ЛОКАЛЬНОЇ БД ---
  useEffect(() => {
    const initDb = async () => {
      // Нова назва файлу, щоб уникнути конфліктів зі старими лабами
      const database = await SQLite.openDatabaseAsync('library_system_final_v19.db');
      setDb(database);
      
      await database.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS climate_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT, 
          timestamp INTEGER, 
          temp REAL, 
          humidity REAL,
          synced INTEGER DEFAULT 0
        );
      `);
      loadLocalData(database);
    };
    initDb();
  }, []);

  // --- 2. ГЕНЕРАТОР ДАНИХ ТА АВТОМАТИКА ---
  useEffect(() => {
    const interval = setInterval(() => {
      // 2.1 Генерація (Емуляція фізики)
      const time = Date.now() / 10000;
      
      // Температура: повільна синусоїда (18-24°C)
      const newTemp = 21 + Math.sin(time * 0.5) * 3 + (Math.random() - 0.5) * 0.5;
      
      // Вологість: більш хаотичні зміни (40-60%)
      const newHum = 50 + Math.cos(time * 0.8) * 9 + (Math.random() - 0.5) * 4;

      setTemp(newTemp);
      setHumidity(newHum);
      saveLog(newTemp, newHum);

      // 2.2 Логіка керування (Правила Варіанту 19)
      if (automationEnabled) {
        
        // --- Правило 1: Кондиціонер ---
        if (newTemp > tempThreshold && !acState) {
          updateDeviceState('ac', true); // Вмикаємо
        } else if (newTemp < tempThreshold - 1.0 && acState) {
          updateDeviceState('ac', false); // Вимикаємо (з гістерезисом 1 градус)
        }

        // --- Правило 2: Зволожувач ---
        if (newHum < humMin) {
            // Сухо (<45%) -> Вмикаємо на максимум (2)
            if (humidifierState !== 2) updateDeviceState('humidifier', 2);
        } else if (newHum > humMax) {
            // Волого (>55%) -> Вимикаємо (0), емулюючи осушення
            if (humidifierState !== 0) updateDeviceState('humidifier', 0);
        } else {
            // Норма (45-55%) -> Тримаємо вимкненим для економії
            if (humidifierState !== 0) updateDeviceState('humidifier', 0);
        }
      }
    }, 2500); // Оновлення кожні 2.5 секунди

    return () => clearInterval(interval);
  }, [db, automationEnabled, tempThreshold, humMin, humMax, acState, humidifierState]);

  // --- 3. РОБОТА З БД ---
  const saveLog = async (t, h) => {
    if (!db) return;
    try {
      await db.runAsync(
        'INSERT INTO climate_logs (timestamp, temp, humidity, synced) VALUES (?, ?, ?, 0)',
        Date.now(), t, h
      );
      loadLocalData(db);
      syncLogsToCloud(); // Спроба відправити в хмару
    } catch (e) { console.error("DB Save Error:", e); }
  };

  const loadLocalData = async (database) => {
    if (!database) return;
    // Беремо останні 20 точок для графіку
    const rows = await database.getAllAsync('SELECT * FROM climate_logs ORDER BY timestamp DESC LIMIT 20');
    const reversed = rows.reverse();
    setHistory(reversed);
    
    if (reversed.length > 0) {
      const avgT = reversed.reduce((a, b) => a + b.temp, 0) / reversed.length;
      const avgH = reversed.reduce((a, b) => a + b.humidity, 0) / reversed.length;
      setStats({ avgT, avgH, count: reversed.length });
    }
  };

  // --- 4. СИНХРОНІЗАЦІЯ (Cloud Sync) ---
  
  // А. Відправка логів (Device -> Cloud)
  const syncLogsToCloud = async () => {
    if (!db) return;
    try {
      const unsynced = await db.getAllAsync('SELECT * FROM climate_logs WHERE synced = 0');
      if (unsynced.length === 0) return;

      const updates = {};
      unsynced.forEach(log => {
        const newKey = push(ref(rtdb, `libraries/${LIBRARY_ID}/logs`)).key;
        updates[`libraries/${LIBRARY_ID}/logs/${newKey}`] = {
          time: log.timestamp,
          temp: log.temp,
          humidity: log.humidity
        };
      });

      await update(ref(rtdb), updates);
      
      // Позначаємо локально як синхронізовані
      for (const log of unsynced) {
        await db.runAsync('UPDATE climate_logs SET synced = 1 WHERE id = ?', log.id);
      }
      setIsOnline(true);
    } catch (e) { 
      setIsOnline(false); // Якщо помилка - ми офлайн
    }
  };

  // Б. Отримання команд (Cloud -> Device)
  // Дозволяє керувати пристроями через консоль Firebase
  useEffect(() => {
    const statusRef = ref(rtdb, `libraries/${LIBRARY_ID}/status`);
    const unsub = onValue(statusRef, (snap) => {
      setIsOnline(true);
      const val = snap.val();
      if (val) {
        // Оновлюємо стан тільки якщо він прийшов ззовні
        if (val.ac !== undefined && val.ac !== acState) setAcState(val.ac);
        if (val.humidifier !== undefined && val.humidifier !== humidifierState) setHumidifierState(val.humidifier);
      }
    }, () => setIsOnline(false));
    return unsub;
  }, []);

  // В. Функція зміни стану (оновлює і стейт, і хмару)
  const updateDeviceState = (device, value) => {
    if (device === 'ac') setAcState(value);
    if (device === 'humidifier') setHumidifierState(value);

    // Пишемо статус в хмару
    const updates = {};
    updates[`libraries/${LIBRARY_ID}/status/${device}`] = value;
    updates[`libraries/${LIBRARY_ID}/status/last_update`] = Date.now();
    update(ref(rtdb), updates).catch(() => setIsOnline(false));
  };

  // --- UI ДАНІ ДЛЯ ГРАФІКІВ ---
  const chartDataTemp = {
    labels: history.map((h, i) => i % 5 === 0 ? new Date(h.timestamp).getSeconds()+'s' : ''),
    datasets: [
        { data: history.length ? history.map(h => h.temp) : [0], color: (opacity=1) => `rgba(255, 99, 132, ${opacity})` },
        // Лінія порогу
        { data: history.length ? history.map(() => tempThreshold) : [0], color: () => `rgba(255, 0, 0, 0.3)`, withDots: false }
    ],
    legend: ["Температура (°C)"]
  };

  const chartDataHum = {
    labels: [],
    datasets: [
        { data: history.length ? history.map(h => h.humidity) : [0], color: (opacity=1) => `rgba(54, 162, 235, ${opacity})` },
        // Лінії меж (мін/макс)
        { data: history.length ? history.map(() => humMin) : [0], color: () => `rgba(0, 0, 255, 0.3)`, withDots: false },
        { data: history.length ? history.map(() => humMax) : [0], color: () => `rgba(0, 0, 255, 0.3)`, withDots: false }
    ],
    legend: ["Вологість (%)"]
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView>
        {/* ЗАГОЛОВОК */}
        <View style={styles.header}>
          <Text style={styles.title}>Library Climate 📚</Text>
          <View style={[styles.badge, {backgroundColor: isOnline ? '#4CAF50':'#999'}]}>
            <Text style={styles.badgeText}>{isOnline ? "CLOUD" : "OFFLINE"}</Text>
          </View>
        </View>

        {/* 1. ПАНЕЛЬ СЕНСОРІВ (ГРАФІКИ) */}
        <View style={styles.card}>
          <View style={styles.row}>
            <View style={styles.sensorBlock}>
              <Text style={styles.label}>Температура</Text>
              <Text style={[styles.val, {color: '#FF6384'}]}>{temp.toFixed(1)}°C</Text>
            </View>
            <View style={styles.sensorBlock}>
              <Text style={styles.label}>Вологість</Text>
              <Text style={[styles.val, {color: '#36A2EB'}]}>{humidity.toFixed(1)}%</Text>
            </View>
          </View>
          
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <LineChart
              data={chartDataTemp} width={SCREEN_WIDTH * 0.85} height={180}
              chartConfig={{...chartConfig, color: (opacity=1)=> `rgba(255, 99, 132, ${opacity})`}}
              bezier style={styles.chart}
            />
            <LineChart
              data={chartDataHum} width={SCREEN_WIDTH * 0.85} height={180}
              chartConfig={{...chartConfig, color: (opacity=1)=> `rgba(54, 162, 235, ${opacity})`}}
              bezier style={styles.chart}
            />
          </ScrollView>
          <Text style={{textAlign:'center', color:'#888', marginTop:5}}>Гортайте вправо для графіка вологості</Text>
        </View>

        {/* 2. ПАНЕЛЬ ПРИСТРОЇВ (ВИКОНАВЦІ) */}
        <View style={styles.card}>
          <Text style={styles.h2}>Керування Обладнанням</Text>
          
          {/* Кондиціонер */}
          <View style={[styles.deviceRow, acState && styles.activeDeviceBg]}>
            <Text style={styles.deviceIcon}>❄️</Text>
            <View style={{flex:1, marginLeft:10}}>
                <Text style={styles.deviceName}>Кондиціонер</Text>
                <Text style={styles.deviceStatus}>{acState ? "ОХОЛОДЖЕННЯ" : "ВИМКНЕНО"}</Text>
            </View>
            <Switch value={acState} onValueChange={(v)=>updateDeviceState('ac', v)} />
          </View>

          {/* Зволожувач */}
          <View style={[styles.deviceRow, humidifierState > 0 && styles.activeDeviceBg]}>
            <Text style={styles.deviceIcon}>💧</Text>
            <View style={{flex:1, marginLeft:10}}>
                <Text style={styles.deviceName}>Система зволоження</Text>
                <Text style={styles.deviceStatus}>
                    {humidifierState === 0 ? "ВИМКНЕНО" : humidifierState === 1 ? "РЕЖИМ 1 (LOW)" : "РЕЖИМ 2 (HIGH)"}
                </Text>
            </View>
          </View>
          {/* Кнопки зволожувача */}
          <View style={styles.buttonRow}>
             <TouchableOpacity onPress={()=>updateDeviceState('humidifier', 0)} style={[styles.btn, humidifierState===0 && styles.btnActive]}><Text>OFF</Text></TouchableOpacity>
             <TouchableOpacity onPress={()=>updateDeviceState('humidifier', 1)} style={[styles.btn, humidifierState===1 && styles.btnActive]}><Text>Lv 1</Text></TouchableOpacity>
             <TouchableOpacity onPress={()=>updateDeviceState('humidifier', 2)} style={[styles.btn, humidifierState===2 && styles.btnActive]}><Text>Lv 2</Text></TouchableOpacity>
          </View>
        </View>

        {/* 3. НАЛАШТУВАННЯ АВТОМАТИКИ */}
        <View style={styles.card}>
          <View style={styles.controlRow}>
            <Text style={styles.h2}>🤖 Авто-режим</Text>
            <Switch value={automationEnabled} onValueChange={setAutomationEnabled} />
          </View>

          {automationEnabled && (
            <View style={styles.settingsBox}>
              <View style={styles.settingRow}>
                <Text style={styles.settingText}>Макс T: <Text style={{fontWeight:'bold'}}>{tempThreshold}°C</Text></Text>
                <View style={{flexDirection:'row'}}>
                  <TouchableOpacity onPress={()=>setTempThreshold(v=>v-0.5)} style={styles.sBtn}><Text>-</Text></TouchableOpacity>
                  <TouchableOpacity onPress={()=>setTempThreshold(v=>v+0.5)} style={styles.sBtn}><Text>+</Text></TouchableOpacity>
                </View>
              </View>

              <View style={styles.settingRow}>
                <Text style={styles.settingText}>Мін Вологість: <Text style={{fontWeight:'bold'}}>{humMin}%</Text></Text>
                <View style={{flexDirection:'row'}}>
                  <TouchableOpacity onPress={()=>setHumMin(v=>v-1)} style={styles.sBtn}><Text>-</Text></TouchableOpacity>
                  <TouchableOpacity onPress={()=>setHumMin(v=>v+1)} style={styles.sBtn}><Text>+</Text></TouchableOpacity>
                </View>
              </View>
            </View>
          )}
        </View>

        {/* СТАТИСТИКА */}
        <View style={styles.card}>
          <Text style={styles.h2}>Інфо</Text>
          <Text>Середня T: {stats.avgT.toFixed(1)}°C</Text>
          <Text>Середня RH: {stats.avgH.toFixed(1)}%</Text>
          <Text>Записів у буфері: {stats.count}</Text>
        </View>
        <View style={{height:50}}/>
      </ScrollView>
    </SafeAreaView>
  );
}

const chartConfig = {
  backgroundGradientFrom: "#fff", backgroundGradientTo: "#fff",
  decimalPlaces: 1,
  color: (opacity = 1) => `rgba(0, 0, 0, ${opacity})`,
  labelColor: (opacity = 1) => `rgba(0, 0, 0, ${opacity})`,
  propsForDots: { r: "3" }
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#f4f4f4', paddingTop: 40 },
  header: { flexDirection: 'row', justifyContent: 'space-between', padding: 20, alignItems: 'center' },
  title: { fontSize: 24, fontWeight: 'bold', color: '#333' },
  badge: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 10 },
  badgeText: { color: 'white', fontWeight: 'bold', fontSize: 12 },
  
  card: { backgroundColor: 'white', margin: 10, padding: 15, borderRadius: 15, elevation: 3 },
  row: { flexDirection: 'row', justifyContent: 'space-around', marginBottom: 15 },
  sensorBlock: { alignItems: 'center' },
  label: { fontSize: 14, color: '#666' },
  val: { fontSize: 32, fontWeight: 'bold' },
  
  chart: { borderRadius: 16, marginRight: 10 },
  
  h2: { fontSize: 18, fontWeight: 'bold', marginBottom: 10, color: '#333' },
  
  deviceRow: { flexDirection: 'row', alignItems: 'center', padding: 10, borderRadius: 10, marginBottom: 10, backgroundColor: '#f9f9f9' },
  activeDeviceBg: { backgroundColor: '#E3F2FD', borderWidth: 1, borderColor: '#2196F3' },
  deviceIcon: { fontSize: 24 },
  deviceName: { fontSize: 16, fontWeight: '600' },
  deviceStatus: { fontSize: 12, color: '#666' },
  
  buttonRow: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 5 },
  btn: { flex: 1, backgroundColor: '#eee', padding: 10, marginHorizontal: 2, alignItems: 'center', borderRadius: 8 },
  btnActive: { backgroundColor: '#2196F3' },
  
  controlRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  settingsBox: { backgroundColor: '#f0f0f0', padding: 10, borderRadius: 10, marginTop: 10 },
  settingRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 },
  settingText: { fontSize: 16 },
  sBtn: { backgroundColor: '#ddd', width: 35, height: 35, justifyContent: 'center', alignItems: 'center', borderRadius: 8, marginLeft: 8 }
});
