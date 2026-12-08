import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { router } from 'expo-router';
import * as Notifications from 'expo-notifications';
import { apiClient } from '../services/apiClient';
import { storage } from '../utils/storage';
import { queryClient } from '../providers/QueryProvider';

const channelId = 'payment-reminders';
const savedTokenKey = 'lcit_payment_push_token';
const endpoint = '/notifications/me/push-device';
const supported = Constants.executionEnvironment !== ExecutionEnvironment.StoreClient;

if (supported) {
  Notifications.setNotificationHandler({
    handleNotification: async notification => {
      const isPaymentReminder = notification.request.content.data.type === 'payment_reminder';
      return {
        shouldShowBanner: isPaymentReminder,
        shouldShowList: isPaymentReminder,
        shouldPlaySound: isPaymentReminder,
        shouldSetBadge: false,
      };
    },
  });
}

export function usePaymentPush(sessionToken: string | null, canNavigate: boolean) {
  useEffect(() => {
    if (!supported || !sessionToken) return;
    const projectId = Constants.easConfig?.projectId ?? Constants.expoConfig?.extra?.eas?.projectId;
    if (!projectId) return;

    const controller = new AbortController();
    let updating = false;
    let permissionRequested = false;
    const updateDevice = (method: 'PUT' | 'DELETE', pushToken: string) =>
      apiClient(endpoint, {
        method,
        skipAuth: true,
        headers: { Authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({ pushToken }),
      });

    async function syncDevice(devicePushToken?: Notifications.DevicePushToken) {
      if (updating || controller.signal.aborted) return;
      updating = true;
      try {
        if (Platform.OS === 'android') {
          await Notifications.setNotificationChannelAsync(channelId, {
            name: 'Nhắc thanh toán tiền ăn',
            importance: Notifications.AndroidImportance.HIGH,
            sound: 'default',
          });
        }
        let permission = await Notifications.getPermissionsAsync();
        if (!permission.granted && permission.canAskAgain && !permissionRequested && !controller.signal.aborted) {
          permissionRequested = true;
          permission = await Notifications.requestPermissionsAsync();
        }
        const previousToken = await storage.getItem(savedTokenKey);
        if (controller.signal.aborted) return;
        if (!permission.granted) {
          if (previousToken) {
            await updateDevice('DELETE', previousToken);
            if (!controller.signal.aborted) await storage.removeItem(savedTokenKey);
          }
          return;
        }
        const { data: pushToken } = await Notifications.getExpoPushTokenAsync({ projectId, devicePushToken });
        if (controller.signal.aborted) return;
        await updateDevice('PUT', pushToken);
        if (controller.signal.aborted) return;
        await storage.setItem(savedTokenKey, pushToken);
        if (previousToken && previousToken !== pushToken) await updateDevice('DELETE', previousToken);
      } catch {
        // Retried when the app returns to the foreground. In-app alerts remain available.
      } finally {
        updating = false;
      }
    }

    void syncDevice();
    const foreground = AppState.addEventListener('change', state => {
      if (state === 'active') void syncDevice();
    });
    const tokenListener = Notifications.addPushTokenListener(token => void syncDevice(token));
    const incoming = Notifications.addNotificationReceivedListener(notification => {
      if (notification.request.content.data.type === 'payment_reminder') {
        void queryClient.invalidateQueries({ queryKey: ['notifications'] });
      }
    });
    return () => {
      controller.abort();
      foreground.remove();
      tokenListener.remove();
      incoming.remove();
    };
  }, [sessionToken]);

  useEffect(() => {
    if (!supported || !canNavigate || !sessionToken) return;
    let handled: string | undefined;
    const openPayment = (response: Notifications.NotificationResponse) => {
      const request = response.notification.request;
      if (response.actionIdentifier !== Notifications.DEFAULT_ACTION_IDENTIFIER ||
          request.content.data.type !== 'payment_reminder' || handled === request.identifier) return;
      handled = request.identifier;
      void Notifications.clearLastNotificationResponseAsync().catch(() => {});
      router.push('/personal-payments');
    };
    const listener = Notifications.addNotificationResponseReceivedListener(openPayment);
    const lastResponse = Notifications.getLastNotificationResponse();
    if (lastResponse) openPayment(lastResponse);
    return () => listener.remove();
  }, [canNavigate, sessionToken]);
}
