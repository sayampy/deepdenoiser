package expo.modules.audioprocessormodule

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Keeps the process (and its JS thread) alive while a file is being denoised.
 *
 * Audio inference is local media processing, not network/data synchronisation.
 * Android 15+ therefore uses the mediaProcessing foreground-service type.
 * Older Android versions use dataSync because mediaProcessing is not available
 * before API 35.
 */
class DenoiseForegroundService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var foregroundStarted = false

    override fun onCreate() {
        super.onCreate()
        createChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!promoteToForeground(startId)) {
            // A quota or platform restriction must not crash the hosting app.
            // The denoise pass can still finish while the activity is visible.
            return START_NOT_STICKY
        }

        acquireWakeLock()
        // The service does not own a durable job. Restarting it after process
        // death would only show a notification without restoring JS inference.
        return START_NOT_STICKY
    }

    private fun promoteToForeground(startId: Int): Boolean {
        if (foregroundStarted) return true

        val serviceType = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM ->
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROCESSING
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ->
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            else -> 0
        }

        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, buildNotification(), serviceType)
            } else {
                startForeground(NOTIFICATION_ID, buildNotification())
            }
            foregroundStarted = true
            true
        } catch (error: SecurityException) {
            Log.e(TAG, "Android denied the denoising foreground service.", error)
            stopSelf(startId)
            false
        } catch (error: RuntimeException) {
            // Includes ForegroundServiceStartNotAllowedException when Android
            // has exhausted the app's time allowance for this service type.
            Log.w(TAG, "Could not start the denoising foreground service.", error)
            stopSelf(startId)
            false
        }
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val powerManager = getSystemService(Context.POWER_SERVICE) as? PowerManager
        wakeLock = powerManager
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG)
            ?.apply { setReferenceCounted(false); acquire(WAKE_LOCK_TIMEOUT_MS) }
    }

    override fun onTimeout(startId: Int, foregroundServiceType: Int) {
        // Android 15+ calls this when the mediaProcessing quota is exhausted.
        // Stop promptly instead of letting the service become an ANR.
        Log.w(TAG, "Foreground-service time limit reached (type=$foregroundServiceType).")
        stopForeground(STOP_FOREGROUND_REMOVE)
        foregroundStarted = false
        releaseWakeLock()
        stopSelf(startId)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        releaseWakeLock()
        foregroundStarted = false
        super.onDestroy()
    }

    private fun releaseWakeLock() {
        runCatching { wakeLock?.takeIf { it.isHeld }?.release() }
        wakeLock = null
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Audio denoising",
            NotificationManager.IMPORTANCE_LOW,
        ).apply { description = "Keeps denoising running in the background" }
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(): Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pendingIntent = launchIntent?.let {
            PendingIntent.getActivity(
                this,
                0,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
        val icon = if (applicationInfo.icon != 0) applicationInfo.icon else android.R.drawable.ic_dialog_info
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(icon)
            .setContentTitle("Denoising audio")
            .setContentText("DeepDenoiser is processing your file in the background")
            .setContentIntent(pendingIntent)
            .setOngoing(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    companion object {
        private const val TAG = "DenoiseFgService"
        private const val CHANNEL_ID = "denoise_service"
        private const val NOTIFICATION_ID = 4101
        private const val WAKE_LOCK_TAG = "DeepDenoiser:Denoise"
        private const val WAKE_LOCK_TIMEOUT_MS = 15L * 60 * 1000

        fun start(context: Context) {
            val intent = Intent(context, DenoiseForegroundService::class.java)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, DenoiseForegroundService::class.java))
        }
    }
}
