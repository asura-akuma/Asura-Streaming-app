package app.asurastreaming.mobile;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(GameCapturePlugin.class); // phone game streaming (screen + game sound + mic + camera bubble)
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
