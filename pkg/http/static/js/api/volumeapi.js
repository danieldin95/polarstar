import {Api} from "./api.js"


export class VolumeApi extends Api {
    // {
    //   uuids: [],
    //   tasks: 'tasks',
    //   name: ''
    // }
    constructor(props) {
        super(props);
        this.pool = this.props.pool;
        this.directory = this.props.directory || "";
    }

    deleteVolume(uuid, force, done, fail) {
        $.DELETE(this.url(uuid, force), done).fail(fail);
    }

    url(uuid, force = false) {
        const params = new URLSearchParams();
        if (this.directory) params.set("directory", this.directory);
        if (force) params.set("force", "true");
        const query = params.toString() ? "?" + params : "";
        if (uuid) {
            return super.url(`/datastore/${this.pool}/volume/${encodeURIComponent(uuid)}${query}`);
        }
        return super.url(`/datastore/${this.pool}/volume${query}`);
    }
}
